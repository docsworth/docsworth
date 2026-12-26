import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { UserError } from "../errors.js";
import { configHome, launchdLogPath, writeAtomic } from "./paths.js";
import { launchdPlist, serviceName, systemdUnit, type UnitSpec } from "./unit.js";

// Installing, starting and stopping the login service with the platform's own service
// manager: launchd's per-user agents on macOS (`gui/<uid>`, started at login), systemd's
// user units on Linux. Every command goes through `run`, so tests see exactly what's asked.

export class ServiceError extends UserError {}

export type Run = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };

export const runSync: Run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000 });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
};

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface ManagerState {
  /** The unit file is there. */
  installed: boolean;
  /** The manager knows the service. */
  loaded: boolean;
  running: boolean;
  pid: number | null;
}

export interface ServiceManager {
  readonly kind: "launchd" | "systemd";
  readonly name: string;
  readonly unitPath: string;
  /** Where the service's output goes, as a person would look for it. */
  readonly logs: string;
  render(spec: Omit<UnitSpec, "name" | "log">): string;
  /** Writes the unit and starts it, or starts it again if it runs. */
  install(text: string): void;
  /** Another process for a service that's loaded: launchd keeps the port meanwhile, if it holds it. */
  restart(): void;
  /** Unloads the unit and loads it again, as it is, which is when launchd opens the port. */
  reload(): void;
  /** Stops and removes the unit; false when there was nothing to remove. */
  uninstall(): boolean;
  state(): ManagerState;
  unitText(): string | null;
}

const said = (r: ReturnType<Run>) => (r.stderr.trim() || r.stdout.trim()).split("\n")[0] || `exit ${r.status ?? "on a signal"}`;
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);

export class Launchd implements ServiceManager {
  readonly kind = "launchd";
  readonly unitPath: string;
  readonly logs: string;
  private readonly target: string;

  constructor(
    readonly name: string,
    private readonly home: string,
    private readonly uid: number,
    private readonly run: Run = runSync,
    private readonly sleep: (ms: number) => void = sleepSync,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.unitPath = join(home, "Library", "LaunchAgents", `${name}.plist`);
    this.logs = launchdLogPath(name, { ...env, HOME: home });
    this.target = `gui/${uid}/${name}`;
  }

  render(spec: Omit<UnitSpec, "name" | "log">): string {
    return launchdPlist({ ...spec, name: this.name, log: this.logs });
  }

  install(text: string): void {
    mkdirSync(dirname(this.logs), { recursive: true, mode: 0o700 });
    writeAtomic(this.unitPath, text, 0o644);
    this.reload();
  }

  reload(): void {
    this.run("launchctl", ["bootout", this.target]); // not loaded is fine
    const load = () => this.run("launchctl", ["bootstrap", `gui/${this.uid}`, this.unitPath]);
    // launchd still has the old one until its process has ended, seconds on a busy Mac, and `print`
    // says so. Until then bootstrap fails with an I/O error, and giving up would leave no service.
    const ending = () => this.run("launchctl", ["print", this.target]).status === 0;
    let r = load();
    for (let i = 1; r.status !== 0 && (i < 5 || (i < 150 && ending())); i++) {
      this.sleep(200);
      r = load();
    }
    if (r.status !== 0) r = load(); // it may have ended since the last try
    if (r.status !== 0) throw new ServiceError(`launchctl couldn't start the service: ${said(r)}`);
  }

  restart(): void {
    const r = this.run("launchctl", ["kickstart", "-k", this.target]);
    if (r.status !== 0) throw new ServiceError(`launchctl couldn't restart the service: ${said(r)}`);
  }

  uninstall(): boolean {
    const had = existsSync(this.unitPath);
    const out = this.run("launchctl", ["bootout", this.target]);
    // A bootout that failed while launchd still has it: the service may still run, so the
    // agent stays, and the person hears why.
    // Nor does no answer at all say that it's gone.
    if (out.status !== 0 && !this.run("launchctl", ["print", this.target]).status) throw new ServiceError(`launchctl couldn't stop the service: ${said(out)}`);
    rmSync(this.unitPath, { force: true });
    return had || out.status === 0;
  }

  state(): ManagerState {
    const r = this.run("launchctl", ["print", this.target]);
    // No answer isn't "not loaded": loading it again on that would let go of a port macOS holds.
    if (r.status === null) throw new ServiceError(`launchctl didn't answer: ${said(r)}`);
    const loaded = r.status === 0;
    const pid = loaded ? /^\s*pid = (\d+)$/m.exec(r.stdout)?.[1] : undefined;
    return { installed: existsSync(this.unitPath), loaded, running: loaded && /^\s*state = running$/m.test(r.stdout), pid: pid ? Number(pid) : null };
  }

  unitText(): string | null {
    return read(this.unitPath);
  }
}

export class Systemd implements ServiceManager {
  readonly kind = "systemd";
  readonly unitPath: string;
  readonly logs: string;
  private readonly unit: string;

  constructor(
    readonly name: string,
    env: NodeJS.ProcessEnv,
    private readonly run: Run = runSync,
  ) {
    this.unit = `${name}.service`;
    this.unitPath = join(configHome(env), "systemd", "user", this.unit);
    this.logs = `journalctl --user -u ${this.unit}`;
  }

  render(spec: Omit<UnitSpec, "name" | "log">): string {
    return systemdUnit({ ...spec, name: this.name });
  }

  private systemctl(...args: string[]): void {
    const r = this.run("systemctl", ["--user", ...args]);
    if (r.status !== 0) throw new ServiceError(`systemctl --user ${args.join(" ")} failed: ${said(r)}`);
  }

  install(text: string): void {
    writeAtomic(this.unitPath, text, 0o644);
    this.systemctl("daemon-reload");
    this.systemctl("enable", this.unit);
    this.systemctl("restart", this.unit); // starts it if it wasn't running
  }

  restart(): void {
    this.systemctl("restart", this.unit);
  }

  reload(): void {
    this.restart(); // nothing holds the port here, so there's nothing to give back
  }

  uninstall(): boolean {
    const had = existsSync(this.unitPath);
    if (had) this.systemctl("disable", "--now", this.unit); // a failure stops here: the unit stays, and its error is said
    rmSync(this.unitPath, { force: true });
    this.run("systemctl", ["--user", "daemon-reload"]);
    return had;
  }

  state(): ManagerState {
    const r = this.run("systemctl", ["--user", "show", this.unit, "-p", "LoadState", "-p", "ActiveState", "-p", "MainPID"]);
    const v = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(r.stdout)?.[1];
    const pid = Number(v("MainPID"));
    return { installed: existsSync(this.unitPath), loaded: r.status === 0 && v("LoadState") === "loaded", running: v("ActiveState") === "active", pid: pid > 0 ? pid : null };
  }

  unitText(): string | null {
    return read(this.unitPath);
  }
}

/** The platform's service manager, or a refusal where there's none Docsworth supports. */
export function managerFor(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, run: Run = runSync): ServiceManager {
  const name = serviceName(env);
  if (platform === "darwin") return new Launchd(name, env.HOME || homedir(), process.getuid!(), run, sleepSync, env);
  if (platform === "linux") return new Systemd(name, env, run);
  throw new ServiceError("the login service needs launchd (macOS) or systemd (Linux); here, run `docsworth serve <dir>` instead");
}
