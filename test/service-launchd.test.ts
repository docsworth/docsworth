import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { loadToken } from "../src/core/serve/token.js";
import { ServiceClient, waitForServer } from "../src/core/service/client.js";
import * as service from "../src/core/service/commands.js";
import { Launchd, runSync } from "../src/core/service/manager.js";
import { serviceStateDir } from "../src/core/service/paths.js";
import { addRepo, setPort } from "../src/core/service/registry.js";
import { heldPort, launchdPlist } from "../src/core/service/unit.js";
import { copyAcme } from "./helpers.js";

// The port guard on the real launchd (desktop app, R9): while the service is loaded, nothing else
// can take its port, however its process ends. Throwaway services, each with its own name, port,
// registry and token, its unit in a temporary home, and unloaded at the end. macOS only: elsewhere
// this file checks nothing, and service-cli.test.ts tries the server's half, handed a socket.

/** Vitest's own, per test: these run at the same time, each waiting mostly on launchd. The last added runs first. */
type Finish = (clean: () => void | Promise<void>) => void;

const uid = process.getuid?.() ?? -1;
const here = process.platform === "darwin" && runSync("launchctl", ["print", `gui/${uid}`]).status === 0;
if (process.platform === "darwin" && !here) console.warn("service-launchd: no login session here (launchctl print gui/<uid> failed), so launchd isn't tried");

/** launchd as the CLI drives it, but started again after a second and not 30. */
class QuickLaunchd extends Launchd {
  /** Written as docsworth did before macOS held the port. */
  before = false;
  override render(spec: Parameters<Launchd["render"]>[0]): string {
    const { port, ...rest } = spec;
    const text = super.render(this.before ? rest : { ...rest, port });
    const quick = text.replace("<key>ThrottleInterval</key>\n\t<integer>30</integer>", "<key>ThrottleInterval</key>\n\t<integer>1</integer>");
    if (quick === text) throw new Error("the unit has no ThrottleInterval to shorten");
    return quick;
  }
}

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });

/** How long anything here may take on a busy machine; it takes about a second on a quiet one. */
const WAIT = 120_000;

let made = 0;

/** A throwaway service over one repo, not installed yet, driven by the CLI's own commands. */
async function throwaway(finish: Finish, opts: { before?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "docsworth-launchd-"));
  finish(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), PATH: process.env.PATH };
  const name = `docsworth-test-${process.pid}-${++made}`;
  const m = new QuickLaunchd(name, home, uid, runSync, undefined, env);
  m.before = opts.before ?? false;
  // Unloaded before its home is removed.
  finish(() => void m.uninstall());
  const repo = copyAcme();
  finish(repo.cleanup);
  mkdirSync(join(env.XDG_CONFIG_HOME, "docsworth"), { recursive: true });
  const port = await freePort();
  addRepo(repo.root, { env, name: "one" });
  setPort(port, env);
  // The CLI from source: launchd runs `node <cli> service run`, with no place for `--import tsx`.
  // Named as the CLI's own file is, or it wouldn't take itself for the program being run.
  const cli = join(home, "cli.js");
  writeFileSync(join(home, "package.json"), '{"type":"module"}\n');
  writeFileSync(cli, `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))};\nregister();\nawait import(${JSON.stringify(new URL("../src/cli.ts", import.meta.url).href)});\n`);
  const out: string[] = [];
  const d: service.ServiceDeps = {
    env,
    platform: "darwin",
    manager: () => m,
    self: { node: process.execPath, cli, built: true },
    token: (rotate) => loadToken(serviceStateDir(env), { rotate }),
    client: (p, token) => new ServiceClient(p, token),
    wait: (p, token) => waitForServer(p, token, WAIT),
    open: async () => "opened",
    canOpen: false,
    signedOut: () => null,
    systemGit: () => true,
    cwd: home,
    out: (line) => void out.push(line),
  };
  const token = () => loadToken(serviceStateDir(env));
  const log = () => (existsSync(m.logs) ? readFileSync(m.logs, "utf8") : "");
  /** Waits until the service answers with another process than `not`, and gives its pid. */
  const up = async (not: number | null = null, on = port): Promise<number> => {
    for (const end = Date.now() + WAIT; Date.now() < end; ) {
      const { pid } = m.state();
      if (pid && pid !== not && (await new ServiceClient(on, token(), 2000).prove()) === "ok") return pid;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the service didn't come back; its log:\n${log()}`);
  };
  const status = async () => {
    out.length = 0;
    await service.status(d);
    return out.filter((l) => l.startsWith("  port: "));
  };
  return { d, m, env, port, token, log, up, status, out };
}

/**
 * A program that wants the port: it tries again as soon as it can, and records what it's sent. On a
 * thread of its own, since this one stands still while it waits for launchctl.
 */
function taker(finish: Finish, port: number) {
  const counts = new Int32Array(new SharedArrayBuffer(12));
  const worker = new Worker(
    `const { createServer } = require("node:http");
     const { workerData: { port, counts } } = require("node:worker_threads");
     const again = () => {
       Atomics.add(counts, 0, 1);
       const s = createServer((req, res) => {
         if (req.headers.authorization) Atomics.add(counts, 2, 1);
         res.writeHead(200, { "content-type": "application/json" }).end("{}");
       });
       s.once("error", () => setTimeout(again, 1));
       s.listen(port, "127.0.0.1", () => Atomics.store(counts, 1, 1));
     };
     again();`,
    { eval: true, workerData: { port, counts } },
  );
  const stop = async () => void (await worker.terminate());
  finish(stop);
  return {
    get tries() {
      return Atomics.load(counts, 0);
    },
    get took() {
      return Atomics.load(counts, 1) === 1;
    },
    get tokens() {
      return Atomics.load(counts, 2);
    },
    stop,
  };
}

/** An open page calling nonstop with the token, whatever answers. */
function page(finish: Finish, port: number, token: string) {
  const agent = new Agent({ keepAlive: false });
  const p = { answered: 0, stop: () => {} };
  let done = false;
  const call = () => {
    if (done) return;
    const req = request({ host: "127.0.0.1", port, path: "/repos", agent, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` } }, (res) => {
      if (res.statusCode === 200) p.answered++;
      res.resume().on("close", () => setImmediate(call));
    });
    req.on("error", () => setTimeout(call, 1)).end();
  };
  call();
  p.stop = () => void (done = true);
  finish(() => p.stop());
  return p;
}

/** Every TCP address `pid` listens on. */
const listens = (pid: number) =>
  new Promise<string[]>((done) =>
    execFile("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], (_err, stdout) =>
      done([...new Set(stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1)))]),
    ),
  );

const HELD = (port: number) => `  port: macOS holds ${port} for the service, so no other program can take it`;
const NOT_HELD = (port: number) => `  port: macOS isn't holding ${port} for the service, so another program could take it while the service is stopped: \`docsworth service restart\` gives it back`;

if (here)
  describe.concurrent("the login service on launchd: nothing else gets its port (desktop app, R9)", { timeout: 4 * WAIT }, () => {
    it("across a kill, an orderly stop and a restart, under a page calling nonstop", async ({ onTestFinished }) => {
      const t = await throwaway(onTestFinished);
      expect(await service.install(t.d, []), t.out.join("\n")).toBe(0);
      const unit = t.m.unitText();
      expect(heldPort(unit!)).toBe(t.port);
      expect(await t.status()).toEqual([HELD(t.port)]);
      const other = taker(onTestFinished, t.port);
      const open = page(onTestFinished, t.port, t.token());

      let pid = await t.up();
      for (const how of ["SIGKILL", "SIGTERM", "restart"] as const) {
        const before = open.answered;
        if (how === "restart") expect(await service.restart(t.d)).toBe(0);
        else process.kill(pid, how);
        const next = await t.up(pid);
        expect(next, how).not.toBe(pid);
        pid = next;
        // The page goes on with the new process.
        for (const end = Date.now() + WAIT; open.answered === before && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
        expect(open.answered, how).toBeGreaterThan(before);
      }
      expect({ took: other.took, tokens: other.tokens }).toEqual({ took: false, tokens: 0 });
      expect(other.tries).toBeGreaterThan(100); // it did try
      expect(await listens(pid)).toEqual([`127.0.0.1:${t.port}`]);
      expect(await t.status()).toEqual([HELD(t.port)]);
      expect(t.m.unitText()).toBe(unit); // a restart writes nothing
      // Its lines still reach the log file, with the socket on its standard input.
      expect(t.log()).toMatch(/docsworth: serving 1 repo at http:\/\/127\.0\.0\.1:\d+\/\n/);
      expect(t.log()).toMatch(/docsworth: one: ready \(local as .+\)\n/);
    });

    it("comes back from a restart when its process has stopped answering, still holding the port", async ({ onTestFinished }) => {
      const t = await throwaway(onTestFinished);
      expect(await service.install(t.d, []), t.out.join("\n")).toBe(0);
      const other = taker(onTestFinished, t.port);
      const pid = await t.up();
      process.kill(pid, "SIGSTOP");
      expect(await service.restart(t.d), t.out.join("\n")).toBe(0);
      expect(t.m.state().pid).not.toBe(pid);
      expect(await t.status()).toEqual([HELD(t.port)]);
      expect(other.took).toBe(false);
    });

    // Each way the test above ends the service, with a unit from before: it can lose the port.
    it.for(["SIGKILL", "SIGTERM", "restart"] as const)("the control, %s: with a unit from before, the port is lost and the token with it", async (how, { onTestFinished }) => {
      const t = await throwaway(onTestFinished, { before: true });
      expect(await service.install(t.d, []), t.out.join("\n")).toBe(0);
      expect(await t.status()).toEqual([`  port: macOS isn't holding ${t.port} for the service (it was installed by an older docsworth), so another program could take it while the service is stopped: run \`docsworth service install\` again`]);
      const other = taker(onTestFinished, t.port);
      const open = page(onTestFinished, t.port, t.token());
      const pid = await t.up();
      if (how === "restart") t.m.restart();
      else process.kill(pid, how);
      for (const end = Date.now() + WAIT; !other.tokens && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
      expect(other.took).toBe(true);
      expect(other.tokens).toBeGreaterThan(0);
      open.stop();
      await other.stop();
      if (how !== "SIGKILL") return;

      // Installing again is what an upgrade asks for, and it closes that.
      t.m.before = false;
      expect(await service.install(t.d, []), t.out.join("\n")).toBe(0);
      expect(await t.status()).toEqual([HELD(t.port)]);
    });

    it("a port taken as it loads: it listens nowhere else, works once the port is free, and a restart gives it back", async ({ onTestFinished }) => {
      const t = await throwaway(onTestFinished);
      const other = taker(onTestFinished, t.port);
      while (!other.took) await new Promise((r) => setTimeout(r, 5));
      const wait = t.d.wait;
      t.d.wait = async () => "unrecognised"; // what it would say, without its minute
      expect(await service.install(t.d, [])).toBe(1);
      t.d.wait = wait;
      const seen = new Set<string>();
      for (const end = Date.now() + WAIT; !/port \d+ is in use/.test(t.log()) && Date.now() < end; ) {
        const { pid } = t.m.state();
        if (pid) for (const a of await listens(pid)) seen.add(a);
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(t.log()).toContain(`port ${t.port} is in use`);
      await other.stop();
      const pid = await t.up();
      for (const a of await listens(pid)) seen.add(a);
      expect([...seen]).toEqual([`127.0.0.1:${t.port}`]);
      expect(other.tokens).toBe(0);
      expect(await t.status()).toEqual([NOT_HELD(t.port)]);
      expect(await service.restart(t.d)).toBe(0);
      expect(await t.status()).toEqual([HELD(t.port)]);
    });

    it("a port changed by hand in service.yaml: it serves there, and status names service install", async ({ onTestFinished }) => {
      const t = await throwaway(onTestFinished);
      expect(await service.install(t.d, []), t.out.join("\n")).toBe(0);
      const old = await t.up();
      const next = await freePort();
      setPort(next, t.env);
      expect(await service.restart(t.d), t.out.join("\n")).toBe(0);
      const pid = await t.up(old, next);
      expect((await listens(pid)).includes(`127.0.0.1:${next}`)).toBe(true);
      expect(await t.status()).toEqual([`  port: macOS isn't holding ${next} for the service (it was installed for port ${t.port}), so another program could take it while the service is stopped: run \`docsworth service install\` again`]);
      expect(await service.install(t.d, []), t.out.join("\n")).toBe(0);
      expect(await t.status()).toEqual([HELD(next)]);
    });
  });
else
  describe("the login service on launchd", () => {
    it("is macOS's: here the unit's text is what's checked", () => {
      expect(heldPort(launchdPlist({ name: "docsworth", node: "/n", cli: "/c", env: {}, port: 4747 }))).toBe(4747);
    });
  });
