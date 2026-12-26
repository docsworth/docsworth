import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Opened } from "../src/core/serve/open-browser.js";
import type { RepoInfo } from "../src/core/serve/repo-host.js";
import { ServiceUnreachable, type Proven } from "../src/core/service/client.js";
import * as answers from "../src/core/service/answers.js";
import * as service from "../src/core/service/commands.js";
import { type ManagerState, ServiceError, type ServiceManager } from "../src/core/service/manager.js";
import { registryPath, serviceStateDir } from "../src/core/service/paths.js";
import { addRepo, readRegistry, setPort } from "../src/core/service/registry.js";
import { findOnPath, heldPort, launchdPlist, recordedCommand, systemdUnit } from "../src/core/service/unit.js";
import { copyAcme } from "./helpers.js";

// What `docsworth service …` and `docsworth open` do and say (R2–R5, R7), with a fake service
// manager, server and browser.

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "docsworth-svc-cmd-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function acme(): string {
  const a = copyAcme();
  cleanups.push(a.cleanup);
  return a.root;
}

class FakeManager implements ServiceManager {
  readonly kind = "launchd";
  readonly name = "docsworth";
  readonly unitPath: string;
  readonly logs = "/h/Library/Logs/docsworth/docsworth.log";
  text: string | null = null;
  restarts = 0;
  reloads = 0;
  onReload = () => {};
  st: ManagerState = { installed: false, loaded: false, running: false, pid: null };
  constructor(dir: string) {
    this.unitPath = join(dir, "docsworth.plist");
  }
  render(spec: Parameters<ServiceManager["render"]>[0]) {
    return launchdPlist({ ...spec, name: this.name, log: this.logs });
  }
  install(text: string) {
    this.text = text;
    this.st = { installed: true, loaded: true, running: true, pid: 42 };
  }
  restart() {
    this.restarts++;
  }
  reload() {
    this.reloads++;
    this.onReload();
    this.st = { installed: true, loaded: true, running: true, pid: 43 };
  }
  uninstall() {
    const had = this.st.installed;
    this.st = { installed: false, loaded: false, running: false, pid: null };
    this.text = null;
    return had;
  }
  state() {
    return this.st;
  }
  unitText() {
    return this.text;
  }
}

function deps(opts: { proven?: Proven; repos?: RepoInfo[] | Error; portHeld?: boolean | null; canOpen?: boolean; opened?: Opened; cwd?: string; built?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const dir = tmp();
  const env = opts.env ?? { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), PATH: "/usr/bin:/bin" };
  const out: string[] = [];
  const opened: string[] = [];
  const m = new FakeManager(dir);
  const node = process.execPath;
  const cli = join(dir, "dist/cli.js");
  mkdirSync(join(dir, "dist"));
  writeFileSync(cli, "");
  let rotated = 0;
  const d: service.ServiceDeps = {
    env,
    platform: "darwin",
    manager: () => m,
    self: { node, cli, built: opts.built ?? true },
    token: (rotate) => {
      if (rotate) rotated++;
      mkdirSync(serviceStateDir(env), { recursive: true });
      return "t".repeat(43);
    },
    client: () => ({
      prove: async () => opts.proven ?? "ok",
      state: async () => {
        if (opts.repos instanceof Error) throw opts.repos;
        return { repos: opts.repos ?? [], portHeld: opts.portHeld === undefined ? true : opts.portHeld };
      },
      issueCode: async () => "c".repeat(22),
    }),
    wait: async () => opts.proven ?? "ok",
    open: async (link) => (opened.push(link), opts.opened ?? "opened"),
    canOpen: opts.canOpen ?? false,
    signedOut: () => null,
    systemGit: () => true,
    cwd: opts.cwd ?? dir,
    out: (line) => out.push(line),
  };
  /** What the unit carries from this environment, as an install from npm has always written it. */
  const unitVars = () => {
    const gh = findOnPath("gh", env.PATH);
    return { PATH: [...new Set([dirname(node), ...(gh ? [dirname(gh)] : []), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":"), XDG_CONFIG_HOME: env.XDG_CONFIG_HOME!, XDG_STATE_HOME: env.XDG_STATE_HOME! };
  };
  return { d, m, out, opened, env, dir, unitVars, rotated: () => rotated, cli, node };
}

/** A path as status prints it: under the home directory, from `~`. */
const shown = (p: string) => (p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p);

const READY = (name: string, login: string | null = null): RepoInfo => ({ name, state: "ready", mode: login ? "github" : "local", login });

describe("service install (R2)", () => {
  it("registers the repos, installs the unit for this node and CLI, waits, reports each repo, and opens the app", async () => {
    const [a, b] = [acme(), acme()];
    const t = deps({ repos: [READY("kb-a", "alice"), { name: "kb-b", state: "unavailable", reason: "no access to acme/b with this token (GitHub said 404)" }], canOpen: true });
    const named = (root: string, name: string) => addRepo(root, { env: t.env, name });
    named(a, "kb-a");
    const code = await service.install(t.d, [b], { port: 4800, rotateToken: true, open: true });
    expect(code).toBe(0);
    expect(readRegistry(t.env).repos.map((r) => r.path)).toEqual([a, b]);
    expect(readRegistry(t.env).port).toBe(4800);
    expect(recordedCommand(t.m.text!, "launchd")).toEqual({ node: t.node, cli: t.cli, path: expect.stringContaining("/usr/bin:/bin:/usr/sbin:/sbin") });
    expect(heldPort(t.m.text!)).toBe(4800);
    expect(t.rotated()).toBe(1);
    expect(t.out[0]).toMatch(/^registered .+: /);
    expect(t.out).toContain(`installed the login service (launchd: ${t.m.unitPath}); it starts at login`);
    expect(t.out).toContain("serving 1 of 2 repos at http://127.0.0.1:4800/");
    expect(t.out.find((l) => l.startsWith("  kb-a"))).toMatch(/^  kb-a  ready {8}github as alice {7} {2}/);
    expect(t.out).toContain("  kb-b  unavailable  no access to acme/b with this token (GitHub said 404)");
    expect(t.opened).toEqual([`http://127.0.0.1:4800/#c=${"c".repeat(22)}`]);
    expect(t.out.at(-1)).toBe("opened Docsworth in your browser");
  });

  it("says where the log is when the service doesn't answer, and exits 1", async () => {
    const t = deps({ proven: "unreachable" });
    expect(await service.install(t.d, [acme()])).toBe(1);
    expect(t.out.at(-1)).toBe("the service didn't answer on port 4747 within 30 s; its log: /h/Library/Logs/docsworth/docsworth.log");
  });

  it("warns about a token or pin in the shell, and a GitHub repo with no gh", async () => {
    const dir = tmp();
    const gh = copyAcme();
    cleanups.push(gh.cleanup);
    writeFileSync(join(gh.root, ".knowledge/config.yaml"), "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n");
    const t = deps({ env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "c"), XDG_STATE_HOME: join(dir, "s"), PATH: "/nowhere", GH_TOKEN: "x", DOCSWORTH_GITHUB_USER: "bob" } });
    await service.install(t.d, [gh.root]);
    expect(t.out.filter((l) => l.startsWith("warning: "))).toEqual([
      "warning: GH_TOKEN is set here, but the service won't use it: it asks gh for each GitHub repo's token",
      "warning: DOCSWORTH_GITHUB_USER is set here, but the service ignores it: each repo's own pin applies (`git config docsworth.githubUser <login>` in the repo)",
      "warning: gh isn't on PATH, and a registered repo reads its ACL from GitHub: install gh and sign in (`gh auth login`), then install again",
    ]);
    expect(t.m.text).not.toContain("GH_TOKEN");
    expect(t.m.text).not.toContain("DOCSWORTH_GITHUB_USER");
  });

  it("says a repo registered already is, and refuses with none, or from source", async () => {
    const a = acme();
    const t = deps();
    await service.install(t.d, [a]);
    t.out.length = 0;
    await service.install(t.d, [a]);
    expect(t.out[0]).toMatch(/ is registered already, as /);
    await expect(service.install(deps().d, [])).rejects.toThrow("no repos are registered: `docsworth service install <dir>...`");
    await expect(service.install(deps({ built: false }).d, [a])).rejects.toThrow("install the service from a built docsworth");
  });

  it("from npm, writes the unit it always wrote, wherever git and gh are", async () => {
    const t = deps({ repos: [READY("one")] });
    let asked = 0;
    await service.install({ ...t.d, systemGit: () => (asked++, false) }, [acme()]);
    expect(t.m.text).toBe(launchdPlist({ name: "docsworth", node: t.node, cli: t.cli, env: t.unitVars(), log: t.m.logs, port: 4747 }));
    expect(t.m.text).not.toMatch(/AssociatedBundleIdentifiers|usr\/local/);
    expect(asked).toBe(0);
  });

  it("from inside the Mac app, names the app and looks where Homebrew installs, so a gh installed later is found", async () => {
    const t = deps({ repos: [READY("one")] });
    const root = acme();
    writeFileSync(join(root, ".knowledge/config.yaml"), "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/docs\n");
    t.d.env = { ...t.env, PATH: tmp() };
    await service.install({ ...t.d, self: { ...t.d.self, app: "com.example.docs" } }, [root]);
    expect(t.m.text).toContain("<string>com.example.docs</string>");
    expect(recordedCommand(t.m.text!, "launchd")!.path!.split(":")).toEqual(expect.arrayContaining(["/opt/homebrew/bin", "/usr/local/bin"]));
    expect(t.out.filter((l) => l.startsWith("warning: gh"))).toEqual(existsSync("/opt/homebrew/bin/gh") || existsSync("/usr/local/bin/gh") ? [] : ["warning: gh isn't installed, and a registered repo reads its ACL from GitHub: install gh and sign in (`gh auth login`)"]);
  });

  it("explains a repo macOS keeps the service out of", () => {
    const eperm = (msg: string) => Object.assign(new Error(msg), { code: "EPERM" });
    expect(service.startHint(eperm("EPERM: operation not permitted, open"), join(homedir(), "Documents/kb"), "darwin").message).toMatch(
      /^EPERM: operation not permitted, open: macOS keeps background services out of Documents, Desktop, Downloads and iCloud Drive; move the repo, or give .+ Full Disk Access$/,
    );
    // From inside the app, never to give its Node that: any script it's asked to run would have it too.
    expect(service.startHint(eperm("EPERM"), join(homedir(), "Documents/kb"), "darwin", true).message).toBe("EPERM: macOS keeps background services out of Documents, Desktop, Downloads and iCloud Drive; move the repo");
    expect(service.startHint(eperm("EPERM"), "/srv/kb", "darwin").message).toBe("EPERM");
    expect(service.startHint(eperm("EPERM"), join(homedir(), "Documents/kb"), "linux").message).toBe("EPERM");
  });
});

describe("service add and remove (R3)", () => {
  it("restart an installed service and report; otherwise say how to start one", async () => {
    const t = deps({ repos: [READY("two")] });
    expect(await service.add(t.d, acme(), "one")).toBe(0);
    expect(t.out.at(-1)).toBe("the service isn't installed: `docsworth service install` starts it");
    expect(t.m.restarts).toBe(0);
    addRepo(acme(), { env: t.env, name: "two" });
    await service.install(t.d, []);
    t.out.length = 0;
    expect(await service.remove(t.d, "one")).toBe(0);
    expect(t.out[0]).toMatch(/^removed one \(.+\) from the service; the repo itself is untouched$/);
    expect(t.m.restarts).toBe(1);
    expect(t.out).toContain("serving 1 of 1 repo at http://127.0.0.1:4747/");
  });
});

describe("removing the last repo (R3)", () => {
  it("is refused while the service is installed, which can't run with none; allowed when it isn't", async () => {
    const t = deps({ repos: [READY("one")] });
    const root = acme();
    await service.install(t.d, [root]);
    const name = readRegistry(t.env).repos[0]!.name;
    await expect(service.remove(t.d, name)).rejects.toThrow(`${name} is the service's last repo: add another first, or \`docsworth service uninstall\``);
    await expect(service.remove(t.d, root)).rejects.toThrow("is the service's last repo");
    expect(readRegistry(t.env).repos).toHaveLength(1);
    await service.uninstall(t.d);
    expect(await service.remove(t.d, name)).toBe(0);
    expect(readRegistry(t.env).repos).toEqual([]);
  });
});

describe("service restart, and who holds the port (desktop app, R9)", () => {
  /** The unit as docsworth wrote it before macOS held the port. */
  const before = (t: ReturnType<typeof deps>) => launchdPlist({ name: "docsworth", node: t.node, cli: t.cli, env: { PATH: "/usr/bin" }, log: t.m.logs });
  const portLine = (t: ReturnType<typeof deps>) => t.out.filter((l) => l.startsWith("  port: "));
  const NOT_HELD = "  port: macOS isn't holding 4747 for the service, so another program could take it while the service is stopped: `docsworth service restart` gives it back";

  it("restarts in place while macOS holds the port, never writing the unit", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    const unit = t.m.text;
    t.out.length = 0;
    expect(await service.restart(t.d)).toBe(0);
    expect([t.m.restarts, t.m.reloads, t.m.text]).toEqual([1, 0, unit]);
    expect(t.out[0]).toBe("serving 1 of 1 repo at http://127.0.0.1:4747/");
    expect(portLine(t)).toEqual([]);
  });

  // null: the unit is this version's, but launchd still runs the one it loaded from before.
  it.for([["another program had it", false], ["launchd runs an older unit", null]] as const)("loads the same unit again once the server answers that it wasn't handed the port (%s), and then says nothing of it", async ([, portHeld]) => {
    const opts: { repos: ReturnType<typeof READY>[]; portHeld: boolean | null } = { repos: [READY("one")], portHeld };
    const t = deps(opts);
    await service.install(t.d, [acme()]);
    const unit = t.m.text;
    t.m.onReload = () => void (opts.portHeld = true);
    t.out.length = 0;
    expect(await service.restart(t.d)).toBe(0);
    expect([t.m.restarts, t.m.reloads, t.m.text]).toEqual([1, 1, unit]);
    expect(t.out.filter((l) => l.startsWith("serving"))).toHaveLength(1);
    expect(portLine(t)).toEqual([]);
  });

  it("never unloads a service that doesn't answer, which would let go of a port macOS holds", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    for (const proven of ["unreachable", "unrecognised"] as const) {
      t.m.restarts = 0;
      expect(await service.restart({ ...t.d, wait: async () => proven })).toBe(1);
      expect([t.m.restarts, t.m.reloads], proven).toEqual([1, 0]);
    }
  });

  it("loads a unit that isn't loaded", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    t.m.st = { installed: true, loaded: false, running: false, pid: null };
    expect(await service.restart(t.d)).toBe(0);
    expect([t.m.restarts, t.m.reloads]).toEqual([0, 1]);
  });

  it("leaves a unit for another port loaded: that wouldn't give this one back, and open pages are at the other", async () => {
    const t = deps({ repos: [READY("one")], portHeld: false });
    await service.install(t.d, [acme()]);
    setPort(4800, t.env);
    expect(await service.restart(t.d)).toBe(0);
    expect([t.m.restarts, t.m.reloads]).toEqual([1, 0]);
  });

  it("status reads the service's state once it has been asked, since asking starts one that had stopped", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    t.m.st = { installed: true, loaded: true, running: false, pid: null };
    const client = t.d.client;
    const asked: service.ServiceDeps["client"] = (...a) => ({ ...client(...a), state: () => ((t.m.st = { installed: true, loaded: true, running: true, pid: 44 }), client(...a).state()) });
    t.out.length = 0;
    expect(await service.status({ ...t.d, client: asked })).toBe(0);
    expect(t.out.slice(1, 3)).toEqual(["  running: yes (pid 44)", "  answering: http://127.0.0.1:4747/ (it proved it holds the token)"]);
  });

  it("restarts a unit from before in place, as it always has: unloading it gives nothing back", async () => {
    const t = deps({ repos: [READY("one")], portHeld: null });
    await service.install(t.d, [acme()]);
    t.m.text = before(t);
    expect(await service.restart(t.d)).toBe(0);
    expect([t.m.restarts, t.m.reloads]).toEqual([1, 0]);
  });

  it("refuses when there's no service to restart", async () => {
    await expect(service.restart(deps().d)).rejects.toThrow("the login service isn't installed: `docsworth service install <dir>...`");
  });

  it("adding a repo gives the port back too", async () => {
    const t = deps({ repos: [READY("one")], portHeld: false });
    await service.install(t.d, [acme()]);
    t.out.length = 0;
    await service.add(t.d, acme(), "two");
    expect([t.m.restarts, t.m.reloads]).toEqual([1, 1]);
    expect(portLine(t)).toEqual([NOT_HELD]); // this fake never gets it back, and it says so
  });

  it("status says whether macOS holds the port, and what gives it back; its exit code doesn't change", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    t.out.length = 0;
    expect(await service.status(t.d)).toBe(0);
    expect(portLine(t)).toEqual(["  port: macOS holds 4747 for the service, so no other program can take it"]);

    const lost = deps({ repos: [READY("one")], portHeld: false });
    await service.install(lost.d, [acme()]);
    lost.out.length = 0;
    expect(await service.status(lost.d)).toBe(0);
    expect(portLine(lost)).toEqual([NOT_HELD]);

    // What the unit asks for can be read with nothing answering.
    const INSTALL = (why: string) => [`  port: macOS isn't holding 4747 for the service (${why}), so another program could take it while the service is stopped: run \`docsworth service install\` again`];
    for (const repos of [[READY("one")], new ServiceUnreachable(4747)]) {
      const old = deps({ repos, portHeld: null });
      await service.install(old.d, [acme()]).catch(() => undefined);
      old.m.text = before(old);
      old.out.length = 0;
      await service.status(old.d);
      expect(portLine(old)).toEqual(INSTALL("it was installed by an older docsworth"));
    }
    const moved = deps({ repos: [READY("one")], portHeld: false });
    setPort(4800, moved.env);
    await service.install(moved.d, [acme()]);
    setPort(4747, moved.env);
    moved.out.length = 0;
    await service.status(moved.d);
    expect(portLine(moved)).toEqual(INSTALL("it was installed for port 4800"));
  });

  it("status says nothing of the port with no answer to go by, not installed, or under systemd", async () => {
    const down = deps({ repos: new ServiceUnreachable(4747) });
    await service.install(down.d, [acme()]).catch(() => undefined);
    down.out.length = 0;
    await service.status(down.d);
    expect(portLine(down)).toEqual([]);
    const none = deps({ repos: [READY("one")] });
    await service.status(none.d);
    expect(portLine(none)).toEqual([]);
    const linux = deps({ repos: [READY("one")], portHeld: null });
    await service.install(linux.d, [acme()]);
    linux.m.text = systemdUnit({ name: "docsworth", node: linux.node, cli: linux.cli, env: { PATH: "/usr/bin" } });
    Object.defineProperty(linux.m, "kind", { value: "systemd" });
    linux.out.length = 0;
    await service.status(linux.d);
    expect(portLine(linux)).toEqual([]);
    expect(linux.out).toContain(`  node: ${shown(linux.node)}: ok`); // it did read the unit
    await service.restart(linux.d);
    expect([linux.m.restarts, linux.m.reloads]).toEqual([1, 0]);
  });
});

describe("service status (R4)", () => {
  it("exits 0 when installed, running, answering and every repo ready, and checks the recorded paths", async () => {
    const t = deps({ repos: [READY("one", "alice")] });
    await service.install(t.d, [acme()]);
    t.out.length = 0;
    expect(await service.status(t.d)).toBe(0);
    expect(t.out[0]).toBe(`docsworth service: launchd docsworth, ${t.m.unitPath}`);
    expect(t.out).toContain("  running: yes (pid 42)");
    expect(t.out).toContain("  answering: http://127.0.0.1:4747/ (it proved it holds the token)");
    expect(t.out).toContain(`  node: ${shown(t.node)}: ok`);
    expect(t.out).toContain(`  docsworth: ${shown(t.cli)}: ok`);
    // No GitHub repo, so a missing gh is no problem: never a complaint (a gh found, as on CI's /usr/bin, is just "ok").
    expect(t.out.filter((l) => l.startsWith("  gh:") && !l.endsWith(": ok"))).toEqual([]);
    expect(t.out.at(-1)).toBe("  log: /h/Library/Logs/docsworth/docsworth.log");
  });

  it("exits 1, saying why, for a repo not ready, a node gone, or nothing answering", async () => {
    const t = deps({ repos: [{ name: "one", state: "unavailable", reason: "GitHub rejected the token (401)" }] });
    await service.install(t.d, [acme()]);
    expect(await service.status(t.d)).toBe(1);
    expect(t.out).toContain("  one  unavailable  GitHub rejected the token (401)");

    const gone = deps({ repos: [READY("one")] });
    await service.install(gone.d, [acme()]);
    gone.m.text = gone.m.text!.replace(gone.node, "/old/nvm/v20/bin/node");
    gone.out.length = 0;
    expect(await service.status(gone.d)).toBe(1);
    expect(gone.out).toContain("  node: /old/nvm/v20/bin/node: missing (upgraded or moved?): run `docsworth service install` again");

    const down = deps({ repos: new ServiceUnreachable(4747) });
    await service.install(down.d, [acme()]).catch(() => undefined);
    down.out.length = 0;
    expect(await service.status(down.d)).toBe(1);
    expect(down.out).toContain("  answering: no: nothing answers on port 4747");
  });

  it("still reports what the server says when launchctl doesn't answer, and exits 1", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    t.m.state = () => {
      throw new ServiceError("launchctl didn't answer: ETIMEDOUT");
    };
    t.out.length = 0;
    expect(await service.status(t.d)).toBe(1);
    expect(t.out.slice(0, 3)).toEqual([`docsworth service: launchd docsworth, ${t.m.unitPath}`, "  running: unknown: launchctl didn't answer: ETIMEDOUT", "  answering: http://127.0.0.1:4747/ (it proved it holds the token)"]);
  });

  it("says when it isn't installed", async () => {
    const t = deps();
    expect(await service.status(t.d)).toBe(1);
    expect(t.out[0]).toBe("docsworth service: launchd docsworth, not installed (`docsworth service install <dir>...`)");
    expect(t.out).toContain("  answering: no: the service has never run here");
  });
});

describe("service uninstall (R5)", () => {
  it("removes the unit, keeps the registry and token, and says there's nothing the second time", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    t.out.length = 0;
    expect(await service.uninstall(t.d)).toBe(0);
    expect(t.out[0]).toBe(`removed the login service (launchd: ${t.m.unitPath})`);
    expect(t.out[1]).toMatch(/^kept the registry \(.+service\.yaml\) and the token \(.+docsworth\/service\)$/);
    expect(await service.uninstall(t.d)).toBe(0);
    expect(t.out[2]).toBe("the login service isn't installed");
  });
});

describe("docsworth open (R7)", () => {
  it("opens the repo named, the one holding the working directory, or the home", async () => {
    const [a, b] = [acme(), acme()];
    const t = deps({ canOpen: true, cwd: join(b, "knowledge") });
    addRepo(a, { env: t.env, name: "a" });
    addRepo(b, { env: t.env, name: "b" });
    await service.open(t.d, "a");
    await service.open(t.d, b);
    await service.open(t.d);
    await service.open({ ...t.d, cwd: tmp() });
    const code = "c".repeat(22);
    expect(t.opened).toEqual([`http://127.0.0.1:4747/r/a/#c=${code}`, `http://127.0.0.1:4747/r/b/#c=${code}`, `http://127.0.0.1:4747/r/b/#c=${code}`, `http://127.0.0.1:4747/#c=${code}`]);
    expect(t.out[0]).toBe("opened a in your browser");
  });

  it("prints the link where it can't open a browser, or the browser didn't", async () => {
    const t = deps({ canOpen: false });
    addRepo(acme(), { env: t.env, name: "a" });
    await service.open(t.d);
    expect(t.out).toEqual([`open this link within a minute; it works once: http://127.0.0.1:4747/#c=${"c".repeat(22)}`]);
    const failed = deps({ canOpen: true, opened: { failed: "osascript exited 1" } });
    addRepo(acme(), { env: failed.env, name: "a" });
    await service.open(failed.d);
    expect(failed.out[0]).toBe("couldn't open a browser (osascript exited 1)");
    expect(failed.out[1]).toMatch(/^open this link within a minute; it works once: /);
  });
});

// What the Mac app asks the CLI (docs: the desktop app's spec, R2 to R8): JSON, never the token.
describe("service status --json (desktop app)", () => {
  it("says what status says, as JSON, with the same exit code and never the token", async () => {
    const t = deps({ repos: [READY("one", "alice")] });
    const root = acme();
    addRepo(root, { env: t.env, name: "one" });
    await service.install(t.d, []);
    const { answer, code } = await answers.status(t.d);
    expect(code).toBe(0);
    expect(answer).toEqual({
      installed: true,
      running: true,
      pid: 42,
      port: 4747,
      team: null,
      proven: "ok",
      repos: [{ ...READY("one", "alice"), path: root }],
      unit: { node: { path: t.node, exists: true }, cli: { path: t.cli, exists: true } },
    });
    expect(JSON.stringify(answer)).not.toContain("t".repeat(43));
  });

  it("names a unit whose node or CLI is gone, and lists the registered folders when nothing answers", async () => {
    const t = deps({ repos: new ServiceUnreachable(4747), proven: "unreachable" });
    const root = acme();
    addRepo(root, { env: t.env, name: "one" });
    await service.install(t.d, []);
    t.m.text = t.m.text!.replace(t.node, "/old/nvm/v20/bin/node");
    const { answer, code } = await answers.status(t.d);
    expect(code).toBe(1);
    expect(answer).toMatchObject({ proven: "unreachable", repos: [{ name: "one", path: root }], unit: { node: { path: "/old/nvm/v20/bin/node", exists: false } } });
  });

  it("says a service that never ran here isn't installed, asking nothing and making no token", async () => {
    const t = deps();
    const { answer, code } = await answers.status(t.d);
    expect(code).toBe(1);
    expect(answer).toEqual({ installed: false, running: false, pid: null, port: 4747, team: null, proven: null, repos: [], unit: null });
    expect(existsSync(serviceStateDir(t.env))).toBe(false);
  });

  it("says running is unknown when launchctl doesn't answer", async () => {
    const t = deps({ repos: [READY("one")] });
    await service.install(t.d, [acme()]);
    t.m.state = () => {
      throw new ServiceError("launchctl didn't answer: ETIMEDOUT");
    };
    expect(await answers.status(t.d)).toMatchObject({ code: 1, answer: { installed: true, running: null, pid: null, proven: "ok" } });
  });
});

describe("service prove --json (desktop app)", () => {
  const CODE = "c".repeat(22);
  async function installed(opts: Parameters<typeof deps>[0] = {}) {
    const t = deps({ repos: [READY("one")], ...opts });
    await service.install(t.d, [acme()]);
    let issued = 0;
    const client = t.d.client;
    const d: service.ServiceDeps = { ...t.d, client: (...a) => ({ ...client(...a), issueCode: async () => (issued++, CODE) }) };
    return { ...t, d, issued: () => issued };
  }
  const pid = (n: number | null): ManagerState => ({ installed: true, loaded: true, running: n !== null, pid: n });

  it("gives the origin and the process that proved itself, and a code only when asked", async () => {
    const t = await installed();
    expect(await answers.prove(t.d)).toEqual({ code: 0, answer: { origin: "http://127.0.0.1:4747", pid: 42 } });
    expect(t.issued()).toBe(0);
    expect(await answers.prove(t.d, { code: true })).toEqual({ code: 0, answer: { origin: "http://127.0.0.1:4747", pid: 42, code: CODE } });
  });

  it("says unreachable or unrecognised, and asks neither for a code", async () => {
    for (const proven of ["unreachable", "unrecognised"] as const) {
      const t = await installed({ proven });
      expect(await answers.prove(t.d, { code: true })).toEqual({ code: 1, answer: { error: { code: proven, message: expect.stringContaining("port 4747") } } });
      expect(t.issued()).toBe(0);
    }
  });

  it("proves again when the process changed as it was asked, and gives the new one's pid", async () => {
    const t = await installed();
    // Stopped, then started by the question: the first proof's process wasn't there before it.
    const pids = [null, 77, 77, 77, 77];
    t.m.state = () => pid(pids.length > 1 ? pids.shift()! : pids[0]!);
    let proofs = 0;
    const client = t.d.client;
    const d: service.ServiceDeps = { ...t.d, client: (...a) => ({ ...client(...a), prove: async () => (proofs++, "ok" as const) }) };
    expect(await answers.prove(d, { code: true })).toEqual({ code: 0, answer: { origin: "http://127.0.0.1:4747", pid: 77, code: CODE } });
    expect([proofs, t.issued()]).toEqual([2, 1]);
  });

  it("never gives a code from a process that ended as it was issued", async () => {
    const t = await installed();
    const pids = [42, 42, 43, 43, 43, 43];
    t.m.state = () => pid(pids.length > 1 ? pids.shift()! : pids[0]!);
    expect(await answers.prove(t.d, { code: true })).toMatchObject({ code: 0, answer: { pid: 43 } });
    expect(t.issued()).toBe(2);
  });

  it("gives up on a service that never stays up", async () => {
    const t = await installed();
    let n = 0;
    t.m.state = () => pid(++n);
    expect(await answers.prove(t.d)).toEqual({ code: 1, answer: { error: { code: "unreachable", message: expect.stringContaining("keeps restarting") } } });
  });

  it("says a server started by hand isn't the service, and asks it for no code", async () => {
    const t = await installed();
    t.m.st = pid(null);
    expect(await answers.prove(t.d, { code: true })).toEqual({ code: 1, answer: { error: { code: "not_a_service", message: expect.any(String) } } });
    expect(t.issued()).toBe(0);
  });

  it("with no token yet, tells an impostor from nothing at all, and makes none", async () => {
    const t = deps({ proven: "unrecognised" });
    expect(await answers.prove(t.d)).toMatchObject({ code: 1, answer: { error: { code: "unrecognised" } } });
    expect(existsSync(serviceStateDir(t.env))).toBe(false);
  });

  it("refuses a team server before asking anything, with a code and without", async () => {
    const t = await installed();
    writeFileSync(registryPath(t.env), `${readFileSync(registryPath(t.env), "utf8")}team:\n  origin: https://docs.example.com\n`);
    const client = t.d.client;
    let asked = 0;
    const d: service.ServiceDeps = { ...t.d, client: (...a) => (asked++, client(...a)) };
    expect(await answers.prove(d, { code: true })).toEqual({ code: 1, answer: { error: { code: "team_mode", message: expect.stringContaining("by invite") } } });
    expect(await answers.prove(d)).toMatchObject({ code: 1, answer: { error: { code: "team_mode" } } });
    expect(asked).toBe(0);
  });
});

describe("service start (desktop app, R4)", () => {
  it("loads a unit that isn't loaded, starts one that stopped, and leaves a running one alone, never writing it", async () => {
    const cases: [ManagerState, [restarts: number, reloads: number]][] = [
      [{ installed: true, loaded: false, running: false, pid: null }, [0, 1]],
      [{ installed: true, loaded: true, running: false, pid: null }, [1, 0]],
      [{ installed: true, loaded: true, running: true, pid: 42 }, [0, 0]],
    ];
    for (const [st, want] of cases) {
      const t = deps({ repos: [READY("one")] });
      await service.install(t.d, [acme()]);
      const unit = t.m.text;
      t.m.st = st;
      t.out.length = 0;
      expect(await service.start(t.d)).toBe(0);
      expect([t.m.restarts, t.m.reloads, t.m.text]).toEqual([...want, unit]);
      expect(t.out[0]).toBe("serving 1 of 1 repo at http://127.0.0.1:4747/");
    }
  });

  it("refuses when there's no service to start", async () => {
    await expect(service.start(deps().d)).rejects.toThrow("the login service isn't installed: `docsworth service install <dir>...`");
  });
});

describe("service check --json (desktop app, R5 and R6)", () => {
  /** Every path under a folder, to show that nothing was written. */
  const tree = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();
  const github = (root: string) => writeFileSync(join(root, ".knowledge/config.yaml"), "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/docs\n");
  /** A directory with an executable gh in it. */
  function withGh(): string {
    const bin = tmp();
    writeFileSync(join(bin, "gh"), "#!/bin/sh\n", { mode: 0o755 });
    return bin;
  }

  it("a folder that loads: nothing in the way, and nothing written", () => {
    const t = deps();
    const root = acme();
    const [here, home] = [tree(root), tree(t.dir)];
    expect(answers.check(t.d, root)).toEqual({ code: 0, answer: { path: root, registered: null, protected: false, config: "ok", github: null } });
    expect([tree(root), tree(t.dir)]).toEqual([here, home]);
    addRepo(root, { env: t.env, name: "one" });
    expect(answers.check(t.d, root).answer).toMatchObject({ registered: "one" });
  });

  it("a folder with no config: the files `init --local` would add, none of them added", () => {
    const t = deps();
    const empty = tmp();
    expect(answers.check(t.d, empty)).toEqual({
      code: 1,
      answer: { path: empty, registered: null, protected: false, config: "none", github: null, init: [".knowledge/config.yaml", ".knowledge/.gitignore", "CODEOWNERS", "knowledge/index.md", "knowledge/glossary.md", "knowledge/guides/writing-pages.md"] },
    });
    expect(tree(empty)).toEqual([]);
  });

  it("a config that doesn't load: broken, with the reason", () => {
    const t = deps();
    const root = acme();
    writeFileSync(join(root, ".knowledge/config.yaml"), "format: 1\nsla: [\n");
    expect(answers.check(t.d, root)).toMatchObject({ code: 1, answer: { config: "broken", problem: expect.stringContaining(".knowledge/config.yaml") } });
  });

  it("a folder macOS keeps services out of: said before anything in it is read, by a link to it too", () => {
    const t = deps();
    const docs = join(t.dir, "Documents");
    mkdirSync(join(docs, "kb"), { recursive: true });
    const link = join(t.dir, "link");
    symlinkSync(join(docs, "kb"), link);
    for (const dir of [join(docs, "kb"), link]) expect(answers.check(t.d, dir), dir).toEqual({ code: 1, answer: { path: dir, registered: null, protected: true, config: null, github: null } });
    expect(answers.check({ ...t.d, platform: "linux" }, link).answer).toMatchObject({ protected: false, config: "none" });
  });

  it("a folder that reads GitHub: gh missing, signed out, or not where the installed service looks", async () => {
    const root = acme();
    github(root);
    const bin = withGh();
    const none = deps({ env: { ...deps().env, PATH: tmp() } });
    expect(answers.check(none.d, root)).toMatchObject({ code: 1, answer: { config: "ok", github: { repo: "acme/docs", gh: "missing" } } });

    const t = deps();
    t.d.env = { ...t.env, PATH: bin };
    expect(answers.check(t.d, root)).toEqual({ code: 0, answer: { path: root, registered: null, protected: false, config: "ok", github: { repo: "acme/docs", gh: "ok" } } });
    expect(answers.check({ ...t.d, signedOut: () => "gh isn't signed in" }, root)).toMatchObject({ code: 1, answer: { github: { gh: "signed_out", message: "gh isn't signed in" } } });

    // Installed when there was no gh, as an npm install can be: its unit's PATH is what counts.
    await service.install(t.d, [acme()]);
    t.m.text = launchdPlist({ name: "docsworth", node: t.node, cli: t.cli, env: { PATH: tmp() }, log: t.m.logs, port: 4747 });
    expect(answers.check(t.d, root)).toMatchObject({ code: 1, answer: { github: { gh: "not_on_service_path", message: expect.stringContaining("docsworth service install") } } });

    // Its docsworth is gone, so it's installed again before it runs, with a PATH of this one's.
    for (const gone of [{ node: join(tmp(), "node"), cli: t.cli }, { node: t.node, cli: join(tmp(), "cli.js") }]) {
      t.m.text = launchdPlist({ name: "docsworth", ...gone, env: { PATH: tmp() }, log: t.m.logs, port: 4747 });
      expect(answers.check(t.d, root)).toMatchObject({ code: 0, answer: { github: { gh: "ok" } } });
    }
  });

  it("asks gh as the service will: its PATH, and never with a token from this environment", async () => {
    const root = acme();
    github(root);
    const bin = withGh();
    const t = deps();
    t.d.env = { ...t.env, PATH: bin, GITHUB_TOKEN: "ghp_mine", GH_TOKEN: "x", DOCSWORTH_GITHUB_USER: "me" };
    let asked: NodeJS.ProcessEnv = {};
    answers.check({ ...t.d, signedOut: (_root, env) => ((asked = env), null) }, root);
    expect([asked.PATH, asked.GITHUB_TOKEN, asked.GH_TOKEN, asked.DOCSWORTH_GITHUB_USER]).toEqual([bin, undefined, undefined, undefined]);
  });

  it("something that isn't a folder", () => {
    const t = deps();
    const file = join(tmp(), "a.md");
    writeFileSync(file, "");
    for (const p of [file, `${file}-gone`]) expect(answers.check(t.d, p)).toEqual({ code: 1, answer: { error: { code: "not_a_folder", message: expect.stringContaining(p) } } });
  });
});
