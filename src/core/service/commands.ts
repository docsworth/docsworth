import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { loadConfig } from "../config.js";
import { printable } from "../printable.js";
import type { Opened } from "../serve/open-browser.js";
import type { RepoInfo } from "../serve/repo-host.js";
import { GUEST_DAYS_MAX, guestLabel } from "../guest.js";
import type { GuestInvited, GuestListing, Invited, PersonListing } from "../team/routes.js";
import { type FrontCheck, ServiceAnswer, type ServiceState, ServiceUnreachable, type Proven } from "./client.js";
import { type ManagerState, type ServiceManager, ServiceError } from "./manager.js";
import { serviceStateDir } from "./paths.js";
import { addRepo, privacyProtected, readRegistry, type Registry, registeredAt, removeRepo, setPort, type TeamConfig } from "./registry.js";
import { findOnPath, heldPort, HOMEBREW_PATH, recordedCommand, unitEnv } from "./unit.js";

// `docsworth service install | add | remove | status | start | restart | uninstall` and `docsworth open`: what
// each does and says, with every outside piece (the service manager, the server, the browser,
// the clock) handed in, so tests drive them without launchd. cli.ts gives the real ones.
//
// In team mode (`team:` in the registry) the CLI is the admin: `service invite | people |
// revoke`, every repo's state read where the admin's routes answer, the front checked through
// the team origin, and no single-use links, since people connect by invite.

export interface Client {
  prove(): Promise<Proven>;
  state(): Promise<ServiceState>;
  issueCode(): Promise<string>;
}

/** The admin's client of a team server. */
export interface TeamClient extends Client {
  proveThrough(): Promise<FrontCheck>;
  invite(login: string, hours?: number): Promise<Invited>;
  people(): Promise<{ people: PersonListing[]; guests: GuestListing[] }>;
  inviteGuest(guest: string, opts: { repos?: readonly string[]; days?: number; hours?: number }): Promise<GuestInvited>;
  revokeGuest(guest: string): Promise<string[]>;
  revoke(target: string): Promise<string[]>;
}

export interface ServiceDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  manager: () => ServiceManager;
  /** This command's own node and CLI, which the unit will run. `built`: the CLI is dist/cli.js, not source. */
  self: { node: string; cli: string; built: boolean; /** The Mac app it's inside, by identifier. */ app?: string | null };
  /** The service's token, created if there's none, replaced with `rotate`. */
  token: (rotate?: boolean) => string;
  client: (port: number, token: string) => Client;
  /** The client of a team server: its admin's routes, and its front. */
  teamClient?: (port: number, token: string, team: TeamConfig) => TeamClient;
  /** Waits for the server on `port` to prove it holds `token`. */
  wait: (port: number, token: string) => Promise<Proven>;
  /** Opens a connect link in the browser. */
  open: (link: string) => Promise<Opened>;
  /** Whether `docsworth open` may open a browser here (macOS, not over SSH, BROWSER isn't none). */
  canOpen: boolean;
  /** Why gh gives no token for the repo at `root`, run in `env`; null when it does. */
  signedOut: (root: string, env: NodeJS.ProcessEnv) => string | null;
  /** Whether macOS's own git works: without the developer tools it's a stub that offers to install them. */
  systemGit: () => boolean;
  cwd: string;
  out: (line: string) => void;
  /** Which volume a path is on, which macOS tells without asking the person anything (stat's `dev`); null when it isn't there. */
  volume?: (path: string) => number | null;
  /** Waits between two looks at the service (setTimeout). */
  pause?: (ms: number) => Promise<void>;
}

const tilde = (p: string, home = homedir()) => (p === home || p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);

/** One line per repo: name, state, who it reads as or why it can't, and where it is. */
export function repoLines(infos: readonly RepoInfo[], reg: Registry): string[] {
  const width = Math.max(0, ...infos.map((r) => r.name.length));
  return infos.flatMap((r) => {
    const path = reg.repos.find((x) => x.name === r.name)?.path;
    const name = r.name.padEnd(width);
    if (r.state === "ready")
      return [
        `  ${name}  ready        ${(r.mode === "github" ? `github as ${printable(r.login ?? "?")}` : "local").padEnd(22)}  ${path ? printable(tilde(path)) : ""}`.trimEnd(),
        ...(r.github === "unreachable" ? [`  ${" ".repeat(width)}  GitHub can't be reached: only internal pages are answered, read-only, until it answers`] : []),
        // Team mode: a team the server's account can't list hides its pages from everyone.
        ...(r.warnings ?? []).map((w) => `  ${" ".repeat(width)}  warning: ${printable(w)}`),
      ];
    if (r.state === "starting") return [`  ${name}  starting`];
    return [`  ${name}  unavailable  ${printable(r.reason ?? "")}`];
  });
}

const homeUrl = (port: number) => `http://127.0.0.1:${port}/`;

export const BY_INVITE = "this service connects people by invite: `docsworth service invite <login>` makes a link, for you too";

function teamClientOf(d: ServiceDeps, reg: Registry, token: string): TeamClient {
  if (!d.teamClient) throw new Error("no client for a team server");
  return d.teamClient(reg.port, token, reg.team!);
}

/** The client that reads every repo's state: in team mode the admin's. */
const lister = (d: ServiceDeps, reg: Registry, token: string): Client => (reg.team ? teamClientOf(d, reg, token) : d.client(reg.port, token));

/** The team origin, and whether it reaches this server: a line for status or install. */
async function frontLine(d: ServiceDeps, reg: Registry, token: string): Promise<FrontCheck> {
  return teamClientOf(d, reg, token).proveThrough();
}

/** Whether any registered repo reads its ACL from GitHub, and so needs gh in the service. */
function needsGitHub(reg: Registry): boolean {
  return reg.repos.some((r) => {
    try {
      return Boolean(loadConfig(r.path).github.repo);
    } catch {
      return false;
    }
  });
}

/** Whether macOS holds the service's port, or what gives it back; null where there's nothing to say. */
function portLine(m: ServiceManager, reg: Registry, state: ServiceState | null): string | null {
  const unit = m.kind === "launchd" ? m.unitText() : null;
  if (unit === null) return null;
  const lost = (why: string) => `macOS isn't holding ${reg.port} for the service${why}, so another program could take it while the service is stopped: `;
  const asked = heldPort(unit);
  if (asked !== reg.port) return `${lost(` (it was installed ${asked === null ? "by an older docsworth" : `for port ${asked}`})`)}run \`docsworth service install\` again`;
  if (!state) return null;
  return state.portHeld ? `macOS holds ${reg.port} for the service, so no other program can take it` : `${lost("")}\`docsworth service restart\` gives it back`;
}

/**
 * Restarts (or starts what isn't running, or installs) and reports each repo; 0 when the server answered. A restart is in place,
 * so macOS keeps a port it holds, whatever state the service is in. Only once the server answers and
 * doesn't say it was handed its port (another program had it as the service loaded, or launchd still
 * has a unit from before) is the unit loaded again, which gives it back. The server says so, since
 * launchctl shows the same either way.
 */
async function startAndReport(d: ServiceDeps, how: "install" | "start" | "restart", reg: Registry): Promise<number> {
  const m = d.manager();
  const token = d.token();
  const answer = async () => {
    const proven = await d.wait(reg.port, token);
    return { proven, state: proven === "ok" ? await lister(d, reg, token).state() : null };
  };
  if (how !== "install") {
    const st = m.state();
    if (!st.loaded) m.reload();
    else if (how === "restart" || !st.running) m.restart();
  }
  let { proven, state } = await answer();
  if (how === "restart" && state && !state.portHeld && heldPort(m.unitText() ?? "") === reg.port) {
    m.reload();
    ({ proven, state } = await answer());
  }
  if (!state) {
    d.out(
      proven === "unreachable"
        ? `the service didn't answer on port ${reg.port} within 30 s; its log: ${printable(tilde(m.logs))}`
        : `something else answers on port ${reg.port}: stop it, or choose another port with \`docsworth service install --port <n>\``,
    );
    return 1;
  }
  const { repos } = state;
  const ready = repos.filter((r) => r.state === "ready").length;
  d.out(`serving ${ready} of ${repos.length} repo${repos.length === 1 ? "" : "s"} at ${homeUrl(reg.port)}`);
  for (const line of repoLines(repos, reg)) d.out(line);
  const port = state.portHeld ? null : portLine(m, reg, state);
  if (port) d.out(`  port: ${port}`);
  if (reg.team) {
    // Not a failure here: the front is often set up after the service.
    const front = await frontLine(d, reg, token);
    d.out(`for the team at ${reg.team.origin}: ${front.ok ? "it reaches this server over HTTPS" : `not reaching this server yet: ${printable(front.why)}`}`);
  }
  return 0;
}

function addAll(d: ServiceDeps, dirs: readonly string[]): void {
  for (const dir of dirs) {
    const had = registeredAt(dir, d.env);
    if (had) {
      d.out(`${printable(tilde(had.path))} is registered already, as ${had.name}`);
      continue;
    }
    const r = addRepo(dir, { env: d.env });
    d.out(`registered ${r.name}: ${printable(tilde(r.path))}`);
    if (d.platform === "darwin" && privacyProtected(r.path))
      d.out(`  macOS keeps background services out of Documents, Desktop, Downloads and iCloud Drive: move ${r.name} elsewhere, or the service can't read it`);
  }
}

/** Where this command looks for gh: its PATH, and from inside the app where Homebrew installs, as its service will. */
export const ownPath = (d: ServiceDeps): string => [d.env.PATH, ...(d.self.app ? HOMEBREW_PATH : [])].filter(Boolean).join(":");

export function builtOnly(d: ServiceDeps): void {
  if (!d.self.built)
    throw new ServiceError("install the service from a built docsworth (`npm run build`, then `node dist/cli.js service install`): from source, it would run this checkout's TypeScript");
}

export async function install(d: ServiceDeps, dirs: readonly string[], opts: { port?: number; rotateToken?: boolean; open?: boolean } = {}): Promise<number> {
  builtOnly(d);
  addAll(d, dirs);
  if (opts.port !== undefined) setPort(opts.port, d.env);
  const reg = readRegistry(d.env);
  if (!reg.repos.length) throw new ServiceError("no repos are registered: `docsworth service install <dir>...`");
  d.token(opts.rotateToken);
  writeUnit(d, reg);
  const code = await startAndReport(d, "install", reg);
  if (code === 0 && reg.team) d.out(BY_INVITE);
  else if (code === 0 && opts.open) await openIn(d, reg, null);
  return code;
}

/** Writes the unit for this node and CLI, with what the person should hear about it, and starts it. */
export function writeUnit(d: ServiceDeps, reg: Registry): void {
  const { app } = d.self;
  const gh = findOnPath("gh", ownPath(d));
  const { vars, warnings } = unitEnv(d.env, { node: d.self.node, gh, ...(app ? { app: { systemGit: d.systemGit() } } : {}) });
  if (!gh && needsGitHub(reg))
    warnings.push(`gh isn't ${app ? "installed" : "on PATH"}, and a registered repo reads its ACL from GitHub: install gh and sign in (\`gh auth login\`)${app ? "" : ", then install again"}`);
  for (const w of warnings) d.out(`warning: ${w}`);
  const m = d.manager();
  m.install(m.render({ node: d.self.node, cli: d.self.cli, env: vars, port: reg.port, app }));
  d.out(`installed the login service (${m.kind}: ${printable(tilde(m.unitPath))}); it starts at login`);
}

/** After a change to the registry: restart an installed service, or say how to start one. */
async function applied(d: ServiceDeps): Promise<number> {
  const m = d.manager();
  if (!m.state().installed) {
    d.out("the service isn't installed: `docsworth service install` starts it");
    return 0;
  }
  return startAndReport(d, "restart", readRegistry(d.env));
}

/** Starts the installed service as it is, or starts it again: neither writes the unit. */
export async function start(d: ServiceDeps, how: "start" | "restart" = "start"): Promise<number> {
  if (!d.manager().state().installed) throw new ServiceError("the login service isn't installed: `docsworth service install <dir>...`");
  return startAndReport(d, how, readRegistry(d.env));
}

export const restart = (d: ServiceDeps): Promise<number> => start(d, "restart");

export async function add(d: ServiceDeps, dir: string, name?: string): Promise<number> {
  const r = addRepo(dir, { env: d.env, name });
  d.out(`registered ${r.name}: ${printable(tilde(r.path))}`);
  if (d.platform === "darwin" && privacyProtected(r.path))
    d.out(`  macOS keeps background services out of Documents, Desktop, Downloads and iCloud Drive: move ${r.name} elsewhere, or the service can't read it`);
  return applied(d);
}

export async function remove(d: ServiceDeps, nameOrDir: string): Promise<number> {
  // The service can't run with no repo: it would fail, and be started again, every 30 s.
  const reg = readRegistry(d.env);
  if (reg.repos.length === 1 && d.manager().state().installed && (reg.repos[0]!.name === nameOrDir || registeredAt(nameOrDir, d.env)))
    throw new ServiceError(`${reg.repos[0]!.name} is the service's last repo: add another first, or \`docsworth service uninstall\``);
  const r = removeRepo(nameOrDir, d.env);
  d.out(`removed ${r.name} (${printable(tilde(r.path))}) from the service; the repo itself is untouched`);
  return applied(d);
}

export async function uninstall(d: ServiceDeps): Promise<number> {
  const m = d.manager();
  d.out(m.uninstall() ? `removed the login service (${m.kind}: ${printable(tilde(m.unitPath))})` : "the login service isn't installed");
  d.out(`kept the registry (${printable(tilde(readRegistry(d.env).file))}) and the token (${printable(tilde(serviceStateDir(d.env)))})`);
  return 0;
}

/** A recorded path: there, and the same as this command's own, or what to do. */
function pathCheck(recorded: string, own: string): string {
  if (!existsSync(recorded)) return `${printable(tilde(recorded))}: missing (upgraded or moved?): run \`docsworth service install\` again`;
  const same = (() => {
    try {
      return realpathSync(recorded) === realpathSync(own);
    } catch {
      return false;
    }
  })();
  return same ? `${printable(tilde(recorded))}: ok` : `${printable(tilde(recorded))}: not this docsworth's (${printable(tilde(own))}); \`docsworth service install\` switches to it`;
}

/** How the service is, read once: for `status`, and for its JSON (answers.ts). */
export async function look(d: ServiceDeps) {
  const m = d.manager();
  const reg = readRegistry(d.env);
  let proven: Proven | null = null;
  let state: ServiceState | null = null;
  let silent = "the service has never run here";
  let front: FrontCheck | null = null;
  if (existsSync(serviceStateDir(d.env))) {
    const token = d.token();
    const client = lister(d, reg, token);
    proven = await client.prove();
    try {
      state = await client.state();
      if (reg.team) front = await frontLine(d, reg, token);
    } catch (err) {
      silent = err instanceof ServiceUnreachable ? `nothing answers on port ${reg.port}` : printable((err as Error).message);
    }
  }
  // Read once it has been asked: where launchd holds the port, asking starts a service that had stopped.
  let manager: ManagerState | null = null;
  let unknown = "";
  try {
    manager = m.state();
  } catch (err) {
    unknown = printable((err as Error).message);
  }
  const text = m.unitText();
  const unit = text ? recordedCommand(text, m.kind) : null;
  const gh = unit ? findOnPath("gh", unit.path ?? undefined) : null;
  const noGh = unit !== null && !gh && needsGitHub(reg);
  const healthy =
    Boolean(manager?.installed && manager.running) &&
    state !== null &&
    state.repos.every((r) => r.state === "ready" && !r.warnings?.length) &&
    front?.ok !== false &&
    (!unit || (existsSync(unit.node) && existsSync(unit.cli))) &&
    !noGh;
  return { m, reg, proven, state, silent, front, manager, unknown, installed: manager ? manager.installed : text !== null, unit, gh, noGh, healthy };
}

export async function status(d: ServiceDeps): Promise<number> {
  const { m, reg, state, silent, front, manager: st, unknown, installed, unit, gh, noGh, healthy } = await look(d);
  d.out(`docsworth service: ${m.kind} ${m.name}, ${installed ? printable(tilde(m.unitPath)) : "not installed (`docsworth service install <dir>...`)"}`);
  d.out(`  running: ${!st ? `unknown: ${unknown}` : st.running ? `yes${st.pid ? ` (pid ${st.pid})` : ""}` : st.loaded ? "no (loaded, not running: see its log)" : "no"}`);
  if (state) {
    d.out(`  answering: ${homeUrl(reg.port)} (it proved it holds the token)`);
    if (front) d.out(`  team: ${reg.team!.origin}: ${front.ok ? "it reaches this server over HTTPS" : printable(front.why)}`);
    for (const line of repoLines(state.repos, reg)) d.out(line);
  } else {
    d.out(`  answering: no: ${silent}`);
    for (const r of reg.repos) d.out(`  ${r.name}: ${printable(tilde(r.path))}`);
  }
  const port = portLine(m, reg, state);
  if (port) d.out(`  port: ${port}`);
  if (unit) {
    d.out(`  node: ${pathCheck(unit.node, d.self.node)}`);
    d.out(`  docsworth: ${pathCheck(unit.cli, d.self.cli)}`);
    if (gh) d.out(`  gh: ${printable(tilde(gh))}: ok`);
    else if (noGh) d.out("  gh: not on the service's PATH, so its GitHub repos can't get a token: install gh, then `docsworth service install` again");
  }
  d.out(`  log: ${printable(tilde(m.logs))}`);
  return healthy ? 0 : 1;
}

/** The repo `docsworth open` means: one named (or at a path), else the one holding cwd, else none (the home). */
function chooseRepo(d: ServiceDeps, reg: Registry, which: string | undefined): string | null {
  if (which !== undefined) {
    const named = reg.repos.find((r) => r.name === which) ?? registeredAt(which, d.env);
    if (!named) throw new ServiceError(`no registered repo is named or at ${which}: see \`docsworth service status\``);
    return named.name;
  }
  const here = (() => {
    try {
      return realpathSync(d.cwd);
    } catch {
      return resolve(d.cwd);
    }
  })();
  const holding = reg.repos.find((r) => {
    try {
      const root = realpathSync(r.path);
      return here === root || here.startsWith(root + sep);
    } catch {
      return false;
    }
  });
  return holding && reg.repos.length > 1 ? holding.name : null;
}

async function openIn(d: ServiceDeps, reg: Registry, repo: string | null): Promise<void> {
  let code: string;
  try {
    code = await d.client(reg.port, d.token()).issueCode();
  } catch (err) {
    if (err instanceof ServiceUnreachable) throw new ServiceError(`the Docsworth service isn't running on port ${reg.port}: see \`docsworth service status\``);
    throw err;
  }
  const link = `${homeUrl(reg.port)}${repo ? `r/${repo}/` : ""}#c=${code}`;
  const what = repo ?? "Docsworth";
  if (d.canOpen) {
    const r = await d.open(link);
    if (r === "opened") return void d.out(`opened ${what} in your browser`);
    d.out(r === "timeout" ? "didn't hear back from the browser" : `couldn't open a browser (${printable(r.failed)})`);
  }
  d.out(`open this link within a minute; it works once: ${link}`);
}

export async function open(d: ServiceDeps, which?: string): Promise<number> {
  const reg = readRegistry(d.env);
  if (!reg.repos.length) throw new ServiceError("no repos are registered: `docsworth service install <dir>...`");
  if (reg.team) throw new ServiceError(BY_INVITE);
  await openIn(d, reg, chooseRepo(d, reg, which));
  return 0;
}

/** The admin's client, once the registry says team mode and the service has run here. */
function admin(d: ServiceDeps): { reg: Registry; client: TeamClient } {
  const reg = readRegistry(d.env);
  if (!reg.team)
    throw new ServiceError(
      `this is for team mode: give the registry (${printable(tilde(reg.file))}) a team section with the https:// address people reach this server at, like \`team: { origin: https://docs.example.com }\``,
    );
  if (!existsSync(serviceStateDir(d.env))) throw new ServiceError("the service has never run here: `docsworth service install` starts it");
  return { reg, client: teamClientOf(d, reg, d.token()) };
}

/** An admin call, with the server's refusal in its own words. */
async function asAdmin<T>(reg: Registry, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ServiceUnreachable) throw new ServiceError(`the Docsworth service isn't running on port ${reg.port}: see \`docsworth service status\``);
    if (err instanceof ServiceAnswer) throw new ServiceError(printable(err.message));
    throw err;
  }
}

/** `--expires`: 30m, 24h or 7d, say, in hours; at most 7 days. */
export function expiresHours(v: string): number {
  const m = /^([1-9]\d{0,4})(m|h|d)$/.exec(v);
  const hours = m ? Number(m[1]) / (m[2] === "m" ? 60 : 1) * (m[2] === "d" ? 24 : 1) : 0;
  if (!(hours > 0 && hours <= 168)) throw new ServiceError("--expires takes how long the link works, at most 7 days: 30m, 24h or 7d, say");
  return hours;
}

/** A time from the service, to the minute, in UTC: the same wherever the admin reads it. */
const when = (iso: string) => `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** "write alpha and read beta", "read alpha, beta and gamma". */
function reach(repos: readonly { name: string; access: string }[]): string {
  const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
  const by = (a: string) => repos.filter((r) => r.access === a).map((r) => printable(r.name));
  return [by("write").length ? `write ${list(by("write"))}` : "", by("read").length ? `read ${list(by("read"))}` : ""].filter(Boolean).join(" and ");
}

/** A day from the service, in UTC. */
const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);
const all = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** `--days`: how long a guest is let in for. */
function guestDays(v: string): number {
  const days = /^[1-9]\d{0,2}$/.test(v) ? Number(v) : 0;
  if (!(days >= 1 && days <= GUEST_DAYS_MAX)) throw new ServiceError(`--days takes a whole number of days, 1 to ${GUEST_DAYS_MAX}`);
  return days;
}

/**
 * `docsworth service invite <login>`: a link that connects one browser as that person, once. With `--guest <name>`
 * instead, someone with no GitHub account, let into the repositories that take guests; again, they're renewed.
 */
export async function invite(d: ServiceDeps, login: string | undefined, opts: { expires?: string; guest?: string; repo?: readonly string[]; days?: string } = {}): Promise<number> {
  if ((login === undefined) === (opts.guest === undefined)) throw new ServiceError("name one person: a GitHub login, or `--guest <name>` for someone with no GitHub account");
  const hours = opts.expires === undefined ? undefined : expiresHours(opts.expires);
  if (login === undefined) return inviteGuest(d, opts.guest!, { ...(hours === undefined ? {} : { hours }), repos: opts.repo ?? [], ...(opts.days === undefined ? {} : { days: guestDays(opts.days) }) });
  if (opts.repo?.length || opts.days !== undefined) throw new ServiceError("--repo and --days are for a guest: GitHub says which repositories someone with an account can read, and until when");
  const { reg, client } = admin(d);
  const r = await asAdmin(reg, () => client.invite(login, hours));
  const who = printable(r.login);
  d.out(`an invite for @${who}, who can ${reach(r.repos)}: ${printable(r.link)}`);
  d.out(`it works once, until ${when(r.expires)}; send it to @${who} alone. Another invite for them replaces it`);
  return 0;
}

async function inviteGuest(d: ServiceDeps, name: string, opts: { repos: readonly string[]; days?: number; hours?: number }): Promise<number> {
  const { reg, client } = admin(d);
  const r = await asAdmin(reg, () => client.inviteGuest(name, opts));
  const who = printable(guestLabel(r.guest));
  const reads = `read the internal pages of ${all(r.repos.map(printable))} and comment on them`;
  d.out(r.renewed ? `renewed ${who}, a guest since ${day(r.since)}, who can ${reads}. A link for another browser: ${printable(r.link)}` : `an invite for ${who}, who can ${reads}: ${printable(r.link)}`);
  d.out(`it works once, until ${when(r.expires)}; send it to them alone. Another invite for them replaces it`);
  d.out(`their access ends on ${day(r.until)}; this command again renews it, and \`docsworth service revoke --guest "${printable(r.guest)}"\` ends it now`);
  d.out("what they comment is kept in the repository under this name, for everyone who can read it");
  return 0;
}

/** `docsworth service people`: who is connected or invited, what they reach, and each client. */
export async function people(d: ServiceDeps): Promise<number> {
  const { reg, client } = admin(d);
  const { people: list, guests } = await asAdmin(reg, () => client.people());
  if (!list.length && !guests.length) return void d.out("nobody is connected or invited: `docsworth service invite <login>`"), 0;
  for (const p of list) {
    const access = p.repos.length ? `${reach(p.repos).replace(/^write/, "writes").replace(/ and read /, " and reads ").replace(/^read/, "reads")}` : "no access now: GitHub gives them none on this server's repos";
    d.out(`@${printable(p.login)} (GitHub id ${p.userId}): ${access}`);
    clients(d, p);
  }
  for (const g of guests) {
    const now = g.ended
      ? `ended on ${day(g.until)}: invite them again to renew, or revoke them to forget them`
      : g.repos.length
        ? `reads ${all(g.repos.map((r) => printable(r.name)))} until ${day(g.until)}`
        : `no access now, until ${day(g.until)}: let into ${all(g.let_into.map(printable))}, which this server doesn't serve now, or which takes no guests`;
    d.out(`${printable(guestLabel(g.name))}: ${now}`);
    clients(d, g);
  }
  return 0;
}

/** What someone is connected by, and their invite. */
function clients(d: ServiceDeps, p: Pick<PersonListing, "tokens" | "invite">): void {
  for (const t of p.tokens)
    d.out(`  ${t.id}  ${t.client.padEnd(9)}  ${t.label ? `${printable(t.label)}  ` : ""}connected ${t.created.slice(0, 10)}, last used ${t.lastUsed}${t.parent ? `, from ${t.parent}` : ""}`);
  if (p.invite) d.out(`  an invite, until ${when(p.invite)}`);
}

/** `docsworth service revoke <login | token id>`, or `--guest <name>`: from the next request, and their sessions now. */
export async function revoke(d: ServiceDeps, target: string | undefined, opts: { guest?: string } = {}): Promise<number> {
  if ((target === undefined) === (opts.guest === undefined)) throw new ServiceError("name one: a GitHub login, a token id from `docsworth service people`, or `--guest <name>`");
  const { reg, client } = admin(d);
  if (target === undefined) {
    const gone = await asAdmin(reg, () => client.revokeGuest(opts.guest!));
    d.out(`revoked ${printable(guestLabel(opts.guest!))}${gone.length ? `: ${gone.length} token${gone.length === 1 ? "" : "s"} (${gone.join(", ")})` : ""}, and any invite outstanding; their sessions are closed`);
    d.out("their comments stay. A guest invited by this name later is someone else, who can't edit them");
    return 0;
  }
  const revoked = await asAdmin(reg, () => client.revoke(target));
  const what = printable(target);
  if (!revoked.length) return void d.out(`revoked ${what}'s outstanding invite; no client of theirs was connected`), 0;
  d.out(`revoked ${what}: ${revoked.length} token${revoked.length === 1 ? "" : "s"} (${revoked.join(", ")}) and any invite outstanding; their sessions are closed`);
  if (revoked.includes(target)) d.out("if more than this client may be exposed, revoke the person (`docsworth service revoke <login>`) and invite them again");
  return 0;
}

/** Why a repo couldn't start, with what to do where macOS's privacy rules are the cause. */
export function startHint(err: unknown, root: string, platform: NodeJS.Platform, inApp = false): Error {
  const e = err as NodeJS.ErrnoException;
  if (platform === "darwin" && (e?.code === "EPERM" || e?.code === "EACCES") && privacyProtected(root))
    return new Error(`${e.message}: macOS keeps background services out of Documents, Desktop, Downloads and iCloud Drive; move the repo${inApp ? "" : `, or give ${dirname(process.execPath)}/node Full Disk Access`}`);
  return err instanceof Error ? err : new Error(String(err));
}
