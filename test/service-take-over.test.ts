import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RepoInfo } from "../src/core/serve/repo-host.js";
import * as answers from "../src/core/service/answers.js";
import type { Proven } from "../src/core/service/client.js";
import type { ServiceDeps } from "../src/core/service/commands.js";
import { type ManagerState, ServiceError, type ServiceManager } from "../src/core/service/manager.js";
import { registryPath, serviceStateDir } from "../src/core/service/paths.js";
import { addRepo, readRegistry } from "../src/core/service/registry.js";
import { isOlder, takeOver } from "../src/core/service/take-over.js";
import { launchdPlist, recordedCommand, recordedEnv, systemdUnit } from "../src/core/service/unit.js";
import { PACKAGE_VERSION } from "../src/core/version.js";
import { copyAcme } from "./helpers.js";

// The Mac app's service in place of an older docsworth's: what counts as older, what stops it, and that
// the old one comes back when a folder it served no longer works. The manager and server are fakes; what
// the server says depends on whose unit is installed, as it would.

/** How often a repo's config was read. */
const read = vi.hoisted(() => ({ configs: 0 }));
vi.mock("../src/core/config.js", async (original) => {
  const real = await original<typeof import("../src/core/config.js")>();
  return { ...real, loadConfig: (...a: Parameters<typeof real.loadConfig>) => (read.configs++, real.loadConfig(...a)) };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-take-over-")));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A docsworth as npm installs one: dist/cli.js, and the package.json beside dist. */
function installed(dir: string, version: string, name = "@docsworth/cli"): string {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
  writeFileSync(join(dir, "dist/cli.js"), "");
  return join(dir, "dist/cli.js");
}

const READY = (name: string): RepoInfo => ({ name, state: "ready", mode: "local", login: null });

interface Server {
  proven?: Proven;
  /** What it says each time it's asked; the last one from then on. */
  repos?: (RepoInfo[] | Error)[];
  /** How many waits for it end with no answer first. */
  answersAfter?: number;
}

function world(o: { version?: string; old?: Server; own?: Server; unitVars?: Record<string, string>; env?: NodeJS.ProcessEnv; running?: boolean; built?: boolean; elsewhere?: boolean } = {}) {
  const dir = tmp();
  const env: NodeJS.ProcessEnv = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"), PATH: "/usr/bin:/bin", ...o.env };
  const oldCli = installed(join(dir, "npm"), o.version ?? "0.1.0");
  const cli = installed(join(dir, "Docsworth.app/cli"), PACKAGE_VERSION);
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  addRepo(acme.root, { env, name: "kb" });
  mkdirSync(serviceStateDir(env), { recursive: true });
  const unit = (path: string, vars: Record<string, string>) => launchdPlist({ name: "docsworth", node: process.execPath, cli: path, env: vars, log: "/l", port: 4747 });
  const before = unit(oldCli, { PATH: "/usr/bin", XDG_CONFIG_HOME: env.XDG_CONFIG_HOME!, XDG_STATE_HOME: env.XDG_STATE_HOME!, ...o.unitVars });
  const m = {
    kind: "launchd",
    name: "docsworth",
    unitPath: join(dir, "docsworth.plist"),
    logs: "/l",
    text: before,
    units: [] as string[],
    render: (spec: Parameters<ServiceManager["render"]>[0]) => launchdPlist({ ...spec, name: "docsworth", log: "/l" }),
    install(text: string) {
      this.units.push(text);
      this.text = text;
    },
    restart() {},
    reload() {},
    uninstall: () => true,
    state: (): ManagerState => ({ installed: true, loaded: true, running: o.running ?? true, pid: 42 }),
    unitText() {
      return this.text;
    },
  } satisfies ServiceManager & { text: string; units: string[] };
  const isOld = () => recordedCommand(m.text, "launchd")!.cli === oldCli;
  const server = (): Server => (isOld() ? o.old : o.own) ?? {};
  let asked = 0;
  const pauses: number[] = [];
  const volumes: string[] = [];
  let waits = 0;
  const out: string[] = [];
  const d: ServiceDeps = {
    env,
    platform: "darwin",
    manager: () => m,
    self: { node: process.execPath, cli, built: o.built ?? true, app: "io.github.docsworth.mac" },
    token: (rotate) => {
      if (rotate) throw new Error("the token was replaced");
      return "t".repeat(43);
    },
    client: () => ({
      prove: async () => server().proven ?? "ok",
      state: async () => {
        const says = server().repos ?? [[READY("kb")]];
        const now = isOld() ? says[0]! : says[Math.min(asked++, says.length - 1)]!;
        if (now instanceof Error) throw now;
        return { repos: now, portHeld: true };
      },
      issueCode: async () => "c".repeat(22),
    }),
    wait: async () => {
      if (!isOld()) waits++;
      return (isOld() || waits > (o.own?.answersAfter ?? 0) ? server().proven : "unreachable") ?? "ok";
    },
    volume: (path) => (volumes.push(path), o.elsewhere && path !== dir ? 2 : 1),
    open: async () => "opened",
    canOpen: false,
    signedOut: () => null,
    systemGit: () => true,
    cwd: dir,
    out: (line) => out.push(line),
    pause: async (ms) => void pauses.push(ms),
  };
  return { d, m, dir, env, root: acme.root, before, oldCli, cli, out, pauses, volumes, waits: () => waits, older: async () => {
      const { answer } = await answers.prove(d);
      return "older" in answer ? answer.older : undefined;
    } };
}

/** What a refusal says, its kind checked too. */
async function refusal(run: Promise<unknown>): Promise<string> {
  const err = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ServiceError);
  return (err as Error).message;
}

describe("whether a service is older than this docsworth", () => {
  it.each([
    ["0.8.0", "0.9.1", true],
    ["0.9.0", "0.9.1", true],
    ["0.9.1", "0.10.0", true],
    ["0.9.9", "1.0.0", true],
    ["0.9.1", "0.9.1", false],
    ["0.10.0", "0.9.1", false],
    ["1.0.0", "0.99.99", false],
    ["0.9.1-rc.1", "0.9.1", false],
    ["latest", "0.9.1", false],
    ["0.8", "0.9.1", false],
    ["0.8.0.1", "0.9.1", false],
  ])("%s, by %s: %s", (a, b, older) => expect(isOlder(a, b)).toBe(older));

  it("the proof says so, with nothing in the way, and so does one with a code", async () => {
    expect(await world({ version: "0.8.0" }).older()).toEqual({ version: "0.8.0", blocked: null, asks: [] });
    expect((await answers.prove(world({ version: "0.8.0" }).d, { code: true })).answer).toMatchObject({ code: "c".repeat(22), older: { version: "0.8.0" } });
  });

  it("says nothing of one as new or newer, of another package, with no package.json, or gone", async () => {
    for (const version of [PACKAGE_VERSION, "99.0.0"]) expect(await world({ version }).older()).toBeUndefined();
    const other = world();
    installed(join(other.dir, "npm"), "0.1.0", "docsworth");
    expect(await other.older()).toBeUndefined();
    const bare = world();
    rmSync(join(bare.dir, "npm/package.json"));
    expect(await bare.older()).toBeUndefined();
    const gone = world();
    rmSync(join(gone.dir, "npm/dist"), { recursive: true });
    expect(await gone.older()).toBeUndefined();
    const noNode = world();
    noNode.m.text = noNode.before.replaceAll(process.execPath, "/gone/node");
    expect(await noNode.older()).toBeUndefined();
  });

  it("names the folders on another drive, and reads nothing in any: macOS would ask the person, who has clicked nothing", async () => {
    const t = world({ version: "0.8.0", elsewhere: true, unitVars: { PATH: "/nowhere" } }); // no gh on it, on any machine
    read.configs = 0;
    expect(await t.older()).toEqual({ version: "0.8.0", blocked: null, asks: ["kb"] });
    expect(t.volumes).toEqual([t.dir, readRegistry(t.env).repos[0]!.path]);
    expect(read.configs).toBe(0);
    await answers.status(t.d); // with no gh on the service's PATH, this reads them
    expect(read.configs).toBeGreaterThan(0);
    t.d.volume = (path) => (path === t.dir ? 1 : null); // unplugged
    expect((await t.older())?.asks).toEqual([]);
    t.d.platform = "linux";
    t.d.volume = () => Math.random();
    expect((await t.older())?.asks).toEqual([]);
  });

  it("finds the volume of a folder by itself", async () => {
    const t = world({ version: "0.8.0" });
    delete t.d.volume;
    expect((await t.older())?.asks).toEqual([]);
    // One that can't be looked at says nothing, and stops nothing.
    const file = registryPath(t.env);
    const locked = join(t.dir, "locked");
    mkdirSync(join(locked, "kb"), { recursive: true });
    writeFileSync(file, readFileSync(file, "utf8").replace(readRegistry(t.env).repos[0]!.path, join(locked, "kb")));
    chmodSync(locked, 0);
    cleanups.push(() => chmodSync(locked, 0o700));
    expect(await t.older()).toEqual({ version: "0.8.0", blocked: null, asks: [] });
  });

  it("says nothing of a team server, which its admin updates", async () => {
    const t = world();
    const file = registryPath(t.env);
    writeFileSync(file, `${readFileSync(file, "utf8")}team:\n  origin: https://docs.example.com\n`);
    t.d.teamClient = () => ({ ...t.d.client(4747, ""), proveThrough: async () => ({ ok: true }), invite: async () => ({}) as never, people: async () => ({ people: [], guests: [] }), revoke: async () => [], inviteGuest: async () => ({}) as never, revokeGuest: async () => [] });
    expect(await t.older()).toBeUndefined();
    expect(await refusal(takeOver(t.d))).toBe("the installed service isn't an older docsworth's, so it stays as it is");
    expect(t.m.units).toEqual([]);
  });
});

describe("what stops it, before anything is changed", () => {
  const blocked = async (t: ReturnType<typeof world>, why: string) => {
    expect((await t.older())?.blocked).toBe(why);
    expect(await refusal(takeOver(t.d))).toBe(`the service stays as it is: ${why}`);
    expect(t.m.units).toEqual([]);
  };

  it("a setting that only the installed one has", async () => {
    await blocked(world({ unitVars: { DOCSWORTH_GITHUB_API_URL: "https://ghe.example/api/v3" } }), "it was installed with a setting the new one wouldn't have (DOCSWORTH_GITHUB_API_URL)");
  });

  it("a setting that only this one has", async () => {
    await blocked(world({ env: { DOCSWORTH_GITHUB_API_URL: "https://ghe.example/api/v3" } }), "it was installed with a setting the new one wouldn't have (DOCSWORTH_GITHUB_API_URL)");
  });

  it("a folder macOS keeps background services out of, before anything in it is read", async () => {
    const t = world();
    const file = registryPath(t.env);
    writeFileSync(file, readFileSync(file, "utf8").replace(readRegistry(t.env).repos[0]!.path, join(t.dir, "Documents/kb")));
    await blocked(t, "kb is in a folder macOS keeps background services out of");
  });

  it("a link to one, wherever the link is", async () => {
    const t = world();
    const file = registryPath(t.env);
    mkdirSync(join(t.dir, "Documents/kb"), { recursive: true });
    symlinkSync(join(t.dir, "Documents/kb"), join(t.dir, "kb"));
    writeFileSync(file, readFileSync(file, "utf8").replace(readRegistry(t.env).repos[0]!.path, join(t.dir, "kb")));
    await blocked(t, "kb is in a folder macOS keeps background services out of");
  });

  it("a service that isn't answering, or a docsworth run from source", async () => {
    const silent = world({ old: { repos: [new Error("no")] } });
    expect(await refusal(takeOver(silent.d))).toContain("the service isn't answering");
    const source = world({ built: false });
    expect(await refusal(takeOver(source.d))).toContain("from a built docsworth");
    expect([...silent.m.units, ...source.m.units]).toEqual([]);
  });
});

describe("taking over", () => {
  it("installs this docsworth's unit, on the same port, with the same token and folders, once they all work", async () => {
    const starting: RepoInfo = { name: "kb", state: "starting" };
    const t = world({ version: "0.8.0", own: { repos: [new Error("busy"), [starting], [READY("kb")]] } });
    const registry = readFileSync(registryPath(t.env), "utf8");
    expect(await takeOver(t.d)).toBe(0);
    expect(t.m.units).toHaveLength(1);
    expect(recordedCommand(t.m.text, "launchd")!.cli).toBe(t.cli);
    expect(t.m.text).toContain("<string>4747</string>");
    expect(readFileSync(registryPath(t.env), "utf8")).toBe(registry);
    expect(t.pauses).toHaveLength(2);
    expect(t.out.at(-1)).toBe(`the service is docsworth ${PACKAGE_VERSION} now, and was 0.8.0`);
    expect(await t.older()).toBeUndefined();
  });

  it("isn't stopped by a folder that didn't work before either", async () => {
    const bad: RepoInfo = { name: "other", state: "unavailable", reason: "no access" };
    const t = world({ old: { repos: [[READY("kb"), bad]] }, own: { repos: [[READY("kb"), bad]] } });
    expect(await takeOver(t.d)).toBe(0);
  });

  it.each<[string, Server, string]>([
    ["a folder can't be read", { repos: [[{ name: "kb", state: "unavailable", reason: "EPERM: operation not permitted" }]] }, "the new service can't serve kb: EPERM: operation not permitted"],
    ["a folder isn't there", { repos: [[]] }, "the new service can't serve kb: it isn't listed"],
    ["a folder never starts", { repos: [[{ name: "kb", state: "starting" }]] }, "the new service didn't start kb within 30 s"],
    ["it stops answering", { repos: [new Error("gone")] }, "the new service didn't start kb within 30 s"],
    ["it never answers", { proven: "unreachable" }, "the new service didn't answer within 30 s"],
    ["it has no pro for an audit collector", { repos: [[{ ...READY("kb"), collector: "off" }]] }, "kb sends its audit log to a collector, which takes Docsworth pro"],
    ["something else answers", { proven: "unrecognised" }, "the new service didn't answer within 30 s"],
  ])("puts the old one back, byte for byte, when %s", async (_, own, why) => {
    const t = world({ version: "0.8.0", own });
    expect(await refusal(takeOver(t.d))).toBe(`${why}. Docsworth 0.8.0 is back, as it was.`);
    expect(t.m.units).toHaveLength(2);
    expect(t.m.text).toBe(t.before);
    expect(t.waits()).toBe(1); // 30 s: macOS has nothing to ask about a folder on its own disk
    expect(t.out).toEqual([]); // the app shows whatever is said beside the reason
  });

  it("gives the person 2 minutes to answer macOS about a folder on another drive", async () => {
    const t = world({ version: "0.8.0", elsewhere: true, own: { answersAfter: 3 } });
    expect(await takeOver(t.d)).toBe(0);
    expect(t.waits()).toBe(4);
    const unanswered = world({ version: "0.8.0", elsewhere: true, own: { answersAfter: 4 } });
    expect(await refusal(takeOver(unanswered.d))).toBe(
      "the new service didn't answer within 2 minutes: macOS may be asking whether it may read kb, on another drive. Answer that, then try again. Docsworth 0.8.0 is back, as it was.",
    );
    expect(unanswered.m.text).toBe(unanswered.before);
  });

  it("says when they answered that it may not, and only of a folder on another drive", async () => {
    const own: Server = { repos: [[{ name: "kb", state: "unavailable", reason: "EPERM: operation not permitted, open '/x'" }]] };
    expect(await refusal(takeOver(world({ version: "0.8.0", elsewhere: true, own }).d))).toBe("macOS doesn't let the new service read kb, on another drive. Docsworth 0.8.0 is back, as it was.");
    const other: Server = { repos: [[{ name: "kb", state: "unavailable", reason: "no access" }]] };
    expect(await refusal(takeOver(world({ version: "0.8.0", elsewhere: true, own: other }).d))).toBe("the new service can't serve kb: no access. Docsworth 0.8.0 is back, as it was.");
  });

  it("gives up on a server that takes seconds to say nothing, by the time that passes", async () => {
    const t = world({ version: "0.8.0" });
    const { now } = performance;
    cleanups.push(() => void (performance.now = now));
    let clock = 0;
    performance.now = () => clock;
    const { client } = t.d;
    let asked = 0;
    t.d.client = (...a) => ({ ...client(...a), state: async () => (t.m.units.length === 1 ? (asked++, (clock += 5000), Promise.reject(new Error("timed out"))) : client(...a).state()) });
    expect(await refusal(takeOver(t.d))).toContain("didn't start kb within 30 s");
    expect(asked).toBe(6);
    expect(t.m.text).toBe(t.before);
  });

  it.each([
    ["doesn't answer", "it doesn't answer; its log is /l"],
    ["won't start", "launchctl couldn't start the service: 6"],
  ])("puts it back when launchd won't start the new one, and says so when the old one %s then", async (how, says) => {
    const t = world({ version: "0.8.0" });
    const install = t.m.install.bind(t.m);
    t.m.install = (text) => {
      install(text);
      if (text !== t.before) throw new ServiceError("launchctl couldn't start the service: 5");
      if (how === "won't start") throw new ServiceError("launchctl couldn't start the service: 6");
      t.d.wait = async () => "unreachable";
    };
    expect(await refusal(takeOver(t.d))).toBe(`launchctl couldn't start the service: 5. Docsworth 0.8.0 was put back, but ${says}`);
    expect(t.m.text).toBe(t.before);
  });
});

describe("a unit's environment, read back", () => {
  const env = { PATH: "/a b:/usr/bin", XDG_STATE_HOME: `/s/&<"'>%$x`, DOCSWORTH_GITHUB_API_URL: "https://g.example/?a=b" };
  const spec = { name: "docsworth", node: "/n", cli: join(dirname("/c/x"), "cli.js"), env };
  it("from launchd's", () => expect(recordedEnv(launchdPlist(spec), "launchd")).toEqual(env));
  it("from systemd's", () => expect(recordedEnv(systemdUnit(spec), "systemd")).toEqual(env));
  it("is empty for a unit with none, or one it can't read", () => expect([recordedEnv("", "launchd"), recordedEnv("nonsense", "systemd")]).toEqual([{}, {}]));
});
