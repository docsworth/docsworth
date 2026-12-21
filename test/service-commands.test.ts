import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Opened } from "../src/core/serve/open-browser.js";
import type { RepoInfo } from "../src/core/serve/repo-host.js";
import { ServiceUnreachable, type Proven } from "../src/core/service/client.js";
import * as service from "../src/core/service/commands.js";
import type { ManagerState, ServiceManager } from "../src/core/service/manager.js";
import { serviceStateDir } from "../src/core/service/paths.js";
import { addRepo, readRegistry } from "../src/core/service/registry.js";
import { launchdPlist, recordedCommand } from "../src/core/service/unit.js";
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

function deps(opts: { proven?: Proven; repos?: RepoInfo[] | Error; canOpen?: boolean; opened?: Opened; cwd?: string; built?: boolean; env?: NodeJS.ProcessEnv } = {}) {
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
      listRepos: async () => {
        if (opts.repos instanceof Error) throw opts.repos;
        return opts.repos ?? [];
      },
      issueCode: async () => "c".repeat(22),
    }),
    wait: async () => opts.proven ?? "ok",
    open: async (link) => (opened.push(link), opts.opened ?? "opened"),
    canOpen: opts.canOpen ?? false,
    cwd: opts.cwd ?? dir,
    out: (line) => out.push(line),
  };
  return { d, m, out, opened, env, rotated: () => rotated, cli, node };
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

  it("explains a repo macOS keeps the service out of", () => {
    const eperm = (msg: string) => Object.assign(new Error(msg), { code: "EPERM" });
    expect(service.startHint(eperm("EPERM: operation not permitted, open"), join(homedir(), "Documents/kb"), "darwin").message).toMatch(
      /^EPERM: operation not permitted, open: macOS keeps background services out of Documents, Desktop, Downloads and iCloud Drive; move the repo, or give .+ Full Disk Access$/,
    );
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
    expect(down.out).toContain("  answering: no: nothing on port 4747");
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
