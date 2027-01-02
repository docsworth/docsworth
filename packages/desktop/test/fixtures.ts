import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { APP, DEV, IDENTIFIER, RUNNER } from "./test-copy.js";

// What the Mac app's end-to-end cases run against: a real login service of this Mac's launchd,
// under a name, a home folder and a port of its own, and what a case asks of it from outside.

export const ROOT = resolve(import.meta.dirname, "../../..");
export const NODE = DEV ? process.execPath : join(APP, "Contents/Helpers/node");
export const CLI = DEV ? join(ROOT, "dist/cli.js") : join(APP, "Contents/Resources/cli/dist/cli.js");
const E2E = DEV ? RUNNER : join(APP, "Contents/MacOS/DesktopE2E");

const THIEF = `
  const http = require("node:http");
  const net = require("node:net");
  // Left alone until the service has the port back. Tried for meanwhile, it could be taken from each new
  // process, which takes seconds to start on a busy Mac: the page would then wait on chance alone.
  const untilTaken = (then) => {
    const c = net.connect(Number(process.argv[1]), "127.0.0.1", () => (c.destroy(), then()));
    c.on("error", () => setTimeout(untilTaken, 50, then));
  };
  const got = { taken: 0, tries: 0, calls: [] };
  let since = 0;
  const attempt = () => {
    got.tries++;
    const s = http.createServer((q, r) => {
      // By the Mac's clock, as the page says when it made the call.
      if (q.headers.authorization === "Bearer the-page") got.calls.push({ made: q.headers.made - since, read: Date.now() - since });
      r.end("{}");
    });
    s.on("error", () => setTimeout(attempt, 1));
    s.listen(Number(process.argv[1]), "127.0.0.1", () => {
      got.taken++;
      since = Date.now();
      setTimeout(() => { s.close(() => untilTaken(attempt)); s.closeAllConnections(); }, 700);
    });
  };
  process.on("message", () => process.send(got));
  // Its case is over, however it went: left behind, it would take the port from the next run's service.
  process.on("disconnect", () => process.exit());
  attempt();
  process.send("ready");
`;

/** What `read` gives, or null for a file that went away: cases run side by side, and each deletes its own data as it ends. */
function ifThere<T>(read: () => T): T | null {
  try {
    return read();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function filesIn(path: string): string[] {
  if (!ifThere(() => statSync(path))?.isDirectory()) return [path];
  return (ifThere(() => readdirSync(path, { withFileTypes: true })) ?? []).flatMap((e) => (e.isDirectory() ? filesIn(join(path, e.name)) : e.isFile() ? [join(path, e.name)] : []));
}

export type Command = (arg: string) => unknown | Promise<unknown>;

/** Answers the case's own requests: `GET /<command>[/<argument>]`. */
export async function control(commands: Record<string, Command>): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    const [name = "", ...rest] = decodeURIComponent(req.url ?? "/").slice(1).split("/");
    void (async () => {
      if (!commands[name]) throw new Error(`no command ${name}`);
      return JSON.stringify((await commands[name](rest.join("/"))) ?? null);
    })().then(
      (body) => res.end(body),
      (err: Error) => res.writeHead(500).end(err.message),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as AddressInfo).port, server };
}

export interface Ran {
  code: number | null;
  out: string;
}

/** Has macOS open the case, as it does an app; its exit code isn't told. What the app does then depends on `open`, whose id it's given: it ends with it. */
function openCase(name: string, env: Record<string, string>, signal: AbortSignal): { child: ChildProcess; files: string[] } {
  const files = ["out", "err"].map((f) => join(env.HOME!, `case-${f}.txt`));
  const given = Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
  const open = 'exec open -g -n -W --env "E2E_STARTED_BY=$$" "$@"';
  return { child: spawn("/bin/sh", ["-c", open, "sh", "--stdout", files[0]!, "--stderr", files[1]!, ...given, APP, "--args", name], { stdio: ["ignore", "pipe", "pipe"], signal }), files };
}

/**
 * Runs one case of the app's, and gives what it printed. `signal`: the test's own, which ends the case with it.
 * `opened`: macOS opens it, for a case that times the app. A CI runner gives what it starts itself a low
 * priority, where the app waits for its turn while its page runs on.
 */
export async function runCase(name: string, env: Record<string, string>, commands: Record<string, Command>, { node = NODE, signal, opened = false, program = E2E }: { node?: string; signal: AbortSignal; opened?: boolean; program?: string }): Promise<Ran> {
  const { port, server } = await control(commands);
  try {
    return await new Promise<Ran>((done) => {
      const all = { ...env, E2E_NODE: node, E2E_CLI: CLI, E2E_CONTROL: String(port) };
      // There's no app to open in DEV, only the program.
      const { child, files } = opened && !DEV ? openCase(name, all, signal) : { child: spawn(program, [name], { env: all, stdio: ["ignore", "pipe", "pipe"], signal }), files: [] };
      let out = "";
      child.on("error", (err) => (out += err.message));
      for (const s of [child.stdout!, child.stderr!]) s.on("data", (d: Buffer) => (out += d));
      child.on("close", (code) => {
        for (const file of files) out += ifThere(() => readFileSync(file, "utf8")) ?? "";
        // What a case measured, for whoever runs it: vitest shows a passing test's own output nowhere.
        if (process.env.E2E_SHOW) appendFileSync(process.env.E2E_SHOW, out);
        done({ code, out });
      });
    });
  } finally {
    server.close();
  }
}

/** A home folder, a service name and a port that are this test's alone, and the service in them. */
export class Service {
  readonly home = mkdtempSync(join(tmpdir(), "docsworth-desktop-"));
  readonly name = `docsworth-desktop-${this.home.slice(-6).toLowerCase()}`;
  readonly folder = join(this.home, "acme");

  /** The CLI its commands are, which its unit then names. */
  private program = CLI;

  /** Another docsworth than the app's: this checkout's, copied, as an npm install is; `version`: an older one, by what it says. */
  useAnother(version?: string): void {
    const other = join(this.home, "other");
    cpSync(join(ROOT, "dist"), join(other, "dist"), { recursive: true });
    const its = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    writeFileSync(join(other, "package.json"), JSON.stringify({ ...its, version: version ?? its.version }));
    // The bundle's own where there is one: a link to a checkout on another drive has macOS ask the person.
    symlinkSync(resolve(dirname(CLI), "../node_modules"), join(other, "node_modules"));
    this.program = join(other, "dist/cli.js");
  }

  /** Gives the folder a config that only this service's own docsworth loads, as a folder that macOS lets only its Node read would be. */
  onlyItsOwnLoads(): void {
    if (this.program === CLI) throw new Error("this service's docsworth is the one under test");
    const edit = (file: string, from: RegExp, to: string) => {
      const text = readFileSync(file, "utf8");
      if (!from.test(text)) throw new Error(`${file} has no ${from}`);
      writeFileSync(file, text.replace(from, to));
    };
    edit(join(dirname(this.program), "core/config.js"), /format: z\.literal\(1\)/, "format: z.any()");
    edit(join(this.folder, ".knowledge/config.yaml"), /^format: 1$/m, "format: 99");
  }

  /** Its web app doesn't say whether it's connected, as none did before the app came (0.9.0). */
  saysNothingOfItsState(): void {
    if (this.program === CLI) throw new Error("this service's web app is the one under test");
    const web = join(dirname(this.program), "web");
    const assets = readdirSync(join(web, "assets")).filter((f) => /\.(js|css)$/.test(f));
    // A browser keeps each for good by its name, which is its content's: another build's have others.
    const names = new RegExp(assets.map((f) => f.replaceAll(".", "\\.")).join("|"), "g");
    let said = 0;
    for (const file of ["index.html", ...assets.map((f) => join("assets", f))]) {
      const text = readFileSync(join(web, file), "utf8");
      if (text.includes("dwState")) said++;
      writeFileSync(join(web, file), text.replaceAll("dwState", "dwOther").replace(names, (f) => `older-${f}`));
    }
    for (const f of assets) renameSync(join(web, "assets", f), join(web, "assets", `older-${f}`));
    if (!said) throw new Error("no script of the web app's says its state");
  }

  /** Its own copy's, never this checkout's. */
  private changeWebApp(): void {
    if (this.program === CLI) throw new Error("this service's web app is the one under test");
    const index = join(dirname(this.program), "web/index.html");
    writeFileSync(index, readFileSync(index, "utf8").replace("<head>", '<head><meta name="changed" content="yes">'));
  }

  constructor(readonly port: number) {
    cpSync(join(ROOT, "examples/acme"), this.folder, { recursive: true });
    // A reader of two restricted pages, so that a case can look for what the app keeps of one.
    mkdirSync(join(this.home, "config/docsworth"), { recursive: true });
    writeFileSync(join(this.home, "config/docsworth/local.yaml"), `name: Ana\nrepos:\n  - path: ${this.folder}\n    teams: [security, platform]\n`);
  }

  get env(): Record<string, string> {
    return {
      E2E_PORT: String(this.port),
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: this.home,
      TMPDIR: tmpdir(),
      USER: userInfo().username,
      XDG_CONFIG_HOME: join(this.home, "config"),
      XDG_STATE_HOME: join(this.home, "state"),
      DOCSWORTH_SERVICE_NAME: this.name,
    };
  }

  cli(...args: string[]): Promise<string> {
    return new Promise((done, fail) => {
      execFile(NODE, [this.program, "service", ...args], { env: this.env }, (err, out, stderr) => (err && !args.includes("--json") ? fail(new Error(stderr || err.message)) : done(out)));
    });
  }

  install(...args: string[]): Promise<string> {
    return this.cli("install", this.folder, "--port", String(this.port), "--no-open", ...args);
  }

  get unit(): string {
    return join(this.home, "Library/LaunchAgents", `${this.name}.plist`);
  }
  unitText(): string | null {
    return existsSync(this.unit) ? readFileSync(this.unit, "utf8") : null;
  }

  /** What the service has said since it was installed. */
  logText(): string {
    return readFileSync(join(this.home, "Library/Logs/docsworth", `${this.name}.log`), "utf8");
  }

  /** launchd's word, which asks nothing of the service itself. */
  pid(): number | null {
    return Number(/^\tpid = (\d+)$/m.exec(execFileSync("launchctl", ["print", this.target], { encoding: "utf8" }))?.[1] ?? 0) || null;
  }

  get target(): string {
    return `gui/${process.getuid!()}/${this.name}`;
  }

  /** What a case can ask of the service from outside the app. */
  commands(): Record<string, Command> {
    return {
      kill: async () => {
        const pid = this.pid();
        if (pid) process.kill(pid, "SIGKILL");
        return pid;
      },
      /** Ended as by `kill`, and then unloaded: launchd would start another, which would have the port first. */
      end: () => {
        process.kill(this.pid()!, "SIGKILL");
        execFileSync("launchctl", ["bootout", this.target]);
      },
      bootout: () => void execFileSync("launchctl", ["bootout", this.target]),
      unit: () => this.unitText(),
      pid: () => this.pid(),
      cli: (args) => this.cli(...args.split(" ")),
      audit: () => this.audit(),
      "app-files-with": (text) => this.appFilesWith(text),
      "change-web-app": () => this.changeWebApp(),
      ...this.impostor(),
      freeze: () => process.kill(this.pid()!, "SIGSTOP"),
      ...this.thief(),
      "old-unit": () => this.reload(true),
      "quick-unit": () => this.reload(false),
    };
  }

  /** Loads the unit again with keys changed: started again a second after it ends and not 30, and as units were before macOS held the port. */
  private async reload(old: boolean): Promise<void> {
    execFileSync("launchctl", ["bootout", this.target]);
    execFileSync("plutil", ["-replace", "ThrottleInterval", "-integer", "1", this.unit]);
    if (old) for (const key of ["Sockets", "inetdCompatibility"]) execFileSync("plutil", ["-remove", key, this.unit]);
    await this.cli("start");
  }

  /** Tries to take the service's port every millisecond, from a process of its own; each time it does, it keeps it a while and notes the page's calls. */
  thief(): Record<string, Command> {
    let child: ChildProcess | null = null;
    return {
      "thief-start": () => {
        this.thieving = child = spawn(process.execPath, ["-e", THIEF, String(this.port)], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
        return new Promise((done) => child!.once("message", () => done(null)));
      },
      "thief-report": () =>
        new Promise((done) => {
          child!.once("message", (report) => (done(report), child!.kill()));
          child!.send("report");
        }),
    };
  }

  /** Another program on this test's port, noting what it's sent since it started. `held`: it answers a call, but not a request for proof, that many ms after it came, and says which came on a connection it had answered. */
  impostor(): Record<string, Command> {
    const seen: string[] = [];
    return {
      "impostor-start": async (held) => {
        seen.length = 0;
        const answered = new WeakSet<object>();
        const server = (this.pretending = createServer((req, res) => {
          seen.push(`${req.method} ${req.url}, ${req.headers.authorization ? "WITH AUTHORIZATION" : "no authorization"}${answered.has(req.socket) ? ", after an answer" : ""}`);
          res.setHeader("access-control-allow-origin", "*");
          if (!held || req.url === "/pair/prove") return void res.end("{}");
          setTimeout(() => (answered.add(req.socket), res.end("{}")), Number(held));
        }));
        // launchd may still be ending the service, which has the port until then. And where the service closed
        // the page's connections itself, macOS keeps the port from another user's program than launchd's for 30 s.
        const listen = () => new Promise<void>((done, fail) => server.once("error", fail).listen(this.port, "127.0.0.1", () => done()));
        for (let i = 0; !this.removed; i++) {
          try {
            return await listen();
          } catch (err) {
            if (i === 450) throw new Error(`${(err as Error).message}: ${execFileSync("/bin/sh", ["-c", `netstat -anv -p tcp | grep "[.]${this.port} " | cut -c1-140; launchctl print ${this.target} | grep -E '^.(state|pid)'; true`], { encoding: "utf8" })}`);
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      },
      "impostor-seen": () => seen,
      "impostor-stop": () => this.stopPretending(),
    };
  }

  private pretending: Server | null = null;
  private stopPretending(): Promise<void> {
    const server = this.pretending;
    return new Promise((done) => (server ? (server.close(() => done()), server.closeAllConnections()) : done()));
  }

  /** The files the app under test keeps that hold `text`: in this home folder and, for what macOS puts in the person's own, by the test program's name. */
  appFilesWith(text: string): string[] {
    const library = join(userInfo().homedir, "Library");
    const places = [join(this.home, "Library"), ...["WebKit", "Caches", "HTTPStorages", "Preferences", "Saved Application State"].map((d) => join(library, d))]
      .filter((d) => existsSync(d))
      .flatMap((d) => (d.startsWith(this.home) ? [d] : readdirSync(d).filter((n) => n.includes(IDENTIFIER)).map((n) => join(d, n))));
    // UTF-8, and UTF-16 as local storage keeps it.
    const wanted = [Buffer.from(text), Buffer.from(text, "utf16le")];
    return places.flatMap(filesIn).filter((file) => {
      const held = ifThere(() => readFileSync(file));
      return held !== null && wanted.some((w) => held.includes(w));
    });
  }

  /** Every audited event of this service's. */
  audit(): unknown[] {
    const out = execFileSync("find", [join(this.home, "state"), "-name", "*.jsonl"], { encoding: "utf8" });
    return out
      .split("\n")
      .filter(Boolean)
      .flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean))
      .map((l) => JSON.parse(l) as unknown);
  }

  private thieving: ChildProcess | null = null;
  private removed = false;

  async remove(): Promise<void> {
    this.removed = true;
    this.thieving?.kill();
    await this.stopPretending();
    await this.cli("uninstall").catch(() => undefined);
    rmSync(this.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}

export type { ChildProcess };
