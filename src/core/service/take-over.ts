import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { printable } from "../printable.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../version.js";
import { builtOnly, look, type ServiceDeps, writeUnit } from "./commands.js";
import { ServiceError } from "./manager.js";
import { keptFromServices } from "./registry.js";
import { CARRIED, recordedEnv } from "./unit.js";

// `docsworth service take-over`: the Mac app's own service in place of an older docsworth's, on the
// person's click. What macOS lets a background program read goes by which program it is, so whether
// the folders still work is only known once they've been tried: if one that was served no longer is,
// the unit from before is put back.

type Looked = Pick<Awaited<ReturnType<typeof look>>, "m" | "reg" | "unit">;

export interface OlderService {
  version: string;
  /** Why it can't be replaced without losing something, or null. */
  blocked: string | null;
  /** The repos on another drive: macOS may ask the person whether the new service may read each. */
  asks: string[];
}

/** Whether release `a` came before `b`, by their numbers. False for anything that isn't a version. */
export function isOlder(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => /^(\d+)\.(\d+)\.(\d+)(?![\d.])/.exec(v)?.slice(1).map(Number));
  if (!x || !y) return false;
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i]! < y[i]!;
}

/** The version of the docsworth whose dist/cli.js this is, from the package.json it came with. */
function versionOf(cli: string): string | null {
  try {
    const { name, version } = JSON.parse(readFileSync(join(dirname(realpathSync(cli)), "../package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return name === PACKAGE_NAME && typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/**
 * The installed service, when an older docsworth than this one installed it. Null for a team server,
 * which its admin updates, and for one whose files are gone: there's no version, nor any going back.
 */
export function olderService(d: ServiceDeps, l: Looked): OlderService | null {
  if (!l.unit || l.reg.team || !existsSync(l.unit.node)) return null;
  const version = versionOf(l.unit.cli);
  return version && isOlder(version, PACKAGE_VERSION) ? { version, blocked: inTheWay(d, l), asks: onAnotherDrive(d, l) } : null;
}

/**
 * What replacing it would lose with no repo failing, or what would have macOS ask about a folder that no
 * service should be in. Nothing in a repo is read to say so: the app asks this with nobody having clicked
 * anything, and reading a folder on another drive would have macOS ask the person about it then.
 */
function inTheWay(d: ServiceDeps, l: Looked): string | null {
  const recorded = recordedEnv(l.m.unitText() ?? "", l.m.kind);
  const own = CARRIED.filter((k) => (recorded[k] || undefined) !== (d.env[k] || undefined));
  if (own.length) return `it was installed with a setting the new one wouldn't have (${own.join(", ")})`;
  const kept = d.platform === "darwin" ? l.reg.repos.find((r) => keptFromServices(r.path, home(d))) : undefined;
  return kept ? `${kept.name} is in a folder macOS keeps background services out of` : null;
}

const home = (d: ServiceDeps) => d.env.HOME || homedir();
const volumeOf = (path: string): number | null => {
  try {
    return statSync(path).dev;
  } catch {
    return null; // gone, unplugged, or in a folder this account can't look in
  }
};

function onAnotherDrive(d: ServiceDeps, l: Looked): string[] {
  if (d.platform !== "darwin") return [];
  const volume = d.volume ?? volumeOf;
  const own = volume(home(d));
  return l.reg.repos.filter((r) => ![own, null].includes(volume(r.path))).map((r) => r.name);
}

const STARTS_WITHIN_MS = 30_000;
const EVERY_MS = 250;

/**
 * Why the service that's there now doesn't do what the one before did, or null: it proves itself, and serves
 * each of `names`. While macOS asks the person about a repo on another drive (`asks`), its server waits on
 * that read and answers nothing, so it has 2 minutes and not 30 s.
 */
async function lost(d: ServiceDeps, port: number, token: string, names: readonly string[], asks: readonly string[]): Promise<string | null> {
  const drive = asks.length ? `${asks.join(", ")}, on another drive` : "";
  let tries = drive ? 4 : 1;
  while ((await d.wait(port, token)) !== "ok")
    if (!--tries) return drive ? `the new service didn't answer within 2 minutes: macOS may be asking whether it may read ${drive}. Answer that, then try again` : "the new service didn't answer within 30 s";
  const pause = d.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let waiting = names[0] ?? "";
  // By the time that passes, not by tries: each may take seconds, and the app stops waiting in the end.
  for (let spent = 0; spent < STARTS_WITHIN_MS; spent += EVERY_MS) {
    if (spent) await pause(EVERY_MS);
    const asked = performance.now();
    const state = await d.client(port, token).state().catch(() => null);
    spent += performance.now() - asked;
    if (!state) continue; // busy, or stopped again: asked until the time is up
    const now = names.map((name) => state.repos.find((r) => r.name === name) ?? { name, state: "unavailable" as const, reason: "it isn't listed" });
    const failed = now.find((r) => r.state === "unavailable");
    if (failed && asks.includes(failed.name) && /EPERM|EACCES/.test(failed.reason ?? "")) return `macOS doesn't let the new service read ${failed.name}, on another drive`;
    if (failed) return `the new service can't serve ${failed.name}: ${printable(failed.reason ?? "it doesn't say why")}`;
    const starting = now.find((r) => r.state !== "ready");
    if (!starting) {
      const unsent = now.find((r) => "collector" in r && r.collector === "off");
      return unsent ? `${unsent.name} sends its audit log to a collector, which takes Docsworth pro` : null;
    }
    waiting = starting.name;
  }
  return `the new service didn't start ${waiting} within 30 s`;
}

/** Replaces an older docsworth's service with this one's: the same folders, port and token, or the old one again. */
export async function takeOver(d: ServiceDeps): Promise<number> {
  builtOnly(d);
  const l = await look(d);
  const older = olderService(d, l);
  if (!older) throw new ServiceError("the installed service isn't an older docsworth's, so it stays as it is");
  if (older.blocked) throw new ServiceError(`the service stays as it is: ${older.blocked}`);
  if (!l.state) throw new ServiceError("the service isn't answering, so what it serves can't be compared: `docsworth service start` first");
  const before = l.m.unitText()!;
  const served = l.state.repos.filter((r) => r.state === "ready").map((r) => r.name);
  const token = d.token();
  const why = await (async () => {
    writeUnit({ ...d, out: () => {} }, l.reg); // said only once it stays
    return lost(d, l.reg.port, token, served, older.asks);
  })().catch((err: unknown) => (err as Error).message);
  if (why === null) {
    d.out(`the service is docsworth ${PACKAGE_VERSION} now, and was ${older.version}`);
    return 0;
  }
  const wrong = await (async () => {
    l.m.install(before);
    return (await d.wait(l.reg.port, token)) === "ok" ? null : `it doesn't answer; its log is ${l.m.logs}`;
  })().catch((err: unknown) => (err as Error).message);
  throw new ServiceError(`${why}. ${wrong === null ? `Docsworth ${older.version} is back, as it was.` : `Docsworth ${older.version} was put back, but ${wrong}`}`);
}
