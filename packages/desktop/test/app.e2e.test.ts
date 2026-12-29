import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- a script, with no types of its own
import { shipped } from "../scripts/shipped.mjs";
import { ROOT, Service } from "./fixtures.js";
import { BESIDE, DEV, OPENED as APP } from "./test-copy.js";

// The built app itself: what's in it, and that it opens. The rest is tried by the case runner in it.

describe.skipIf(DEV)("Docsworth.app", () => {
  const cli = join(APP, "Contents/Resources/cli");
  const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;

  it("holds the packages npm would install for the CLI, each at the lockfile's version", () => {
    const lock = json(join(ROOT, "package-lock.json")).packages as Record<string, { version: string }>;
    const inside = (dir: string): string[] =>
      readdirSync(join(cli, dir), { withFileTypes: true }).flatMap((e) => {
        if (e.name.startsWith("@")) return inside(join(dir, e.name));
        const at = join(dir, e.name);
        const nested = readdirSync(join(cli, at)).includes("node_modules") ? inside(join(at, "node_modules")) : [];
        return [at, ...nested];
      });
    const found = Object.fromEntries(inside("node_modules").map((at) => [at, json(join(cli, at, "package.json")).version as string]));
    // npm's own answer, for the same lockfile.
    const listed = execFileSync("npm", ["ls", "--omit=dev", "--all", "--parseable", "--package-lock-only", "--workspaces=false"], { cwd: ROOT, encoding: "utf8" });
    const wanted = [...new Set(listed.split("\n").filter((l) => l.includes("node_modules/")).map((l) => l.slice(l.indexOf("node_modules/"))))];
    expect(Object.keys(found).sort()).toEqual(wanted.sort());
    for (const [at, version] of Object.entries(found)) expect([at, version]).toEqual([at, lock[at]!.version]);
  });

  it("says what others wrote of it, with each part's license, and holds the Sparkle that's pinned", () => {
    const lock = json(join(ROOT, "package-lock.json")).packages as Record<string, { version: string }>;
    const node = json(join(ROOT, "packages/desktop/scripts/node-pin.json"));
    const sparkle = json(join(ROOT, "packages/desktop/Package.resolved")).pins[0].state.version as string;
    const parts = [`Node.js ${node.version}`, `Sparkle ${sparkle}`, ...(shipped(json(join(ROOT, "package-lock.json"))) as string[]).map((at) => `${at.slice(at.lastIndexOf("node_modules/") + 13)} ${lock[at]!.version}`)];
    const notices = readFileSync(join(APP, "Contents/Resources/THIRD-PARTY-NOTICES.txt"), "utf8");
    expect(parts.filter((p) => !notices.includes(`\n${p} (`))).toEqual([]);
    const listed = (json(join(APP, "Contents/Resources/sbom.cdx.json")).components as { name: string; version: string }[]).map((c) => `${c.name} ${c.version}`);
    expect([...new Set(parts)].filter((p) => !listed.includes(p))).toEqual([]);
    const info = join(APP, "Contents/Frameworks/Sparkle.framework/Versions/B/Resources/Info.plist");
    expect(execFileSync("plutil", ["-extract", "CFBundleShortVersionString", "raw", info], { encoding: "utf8" }).trim()).toBe(sparkle);
  });

  // A download has one (release.mjs). Without it the app asks nothing about updates, and is never replaced by ours.
  it("has no address to look for updates at, built from source", () => {
    const plist = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", join(APP, "Contents/Info.plist")], { encoding: "utf8" })) as Record<string, unknown>;
    expect([plist.SUFeedURL, plist.SUPublicEDKey]).toEqual([undefined, undefined]);
  });

  it("holds the Node that's pinned, allowed to compile what it runs and nothing more", () => {
    const node = join(APP, "Contents/Helpers/node");
    expect(execFileSync(node, ["--version"], { encoding: "utf8" }).trim()).toBe(`v${json(join(ROOT, "packages/desktop/scripts/node-pin.json")).version}`);
    const entitlements = execFileSync("codesign", ["-d", "--entitlements", "-", "--xml", node], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    expect(entitlements.match(/<key>[^<]*<\/key>/g)).toEqual(["<key>com.apple.security.cs.allow-jit</key>"]);
  });

  it("isn't built with another Node than the one pinned", () => {
    const home = mkdtempSync(join(tmpdir(), "docsworth-bundle-test-"));
    try {
      const { version } = json(join(ROOT, "packages/desktop/scripts/node-pin.json"));
      const cache = join(home, "Library/Caches/docsworth-desktop");
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, `node-v${version}-darwin-arm64.tar.xz`), "not that one");
      const built = spawnSync(process.execPath, [join(ROOT, "packages/desktop/scripts/bundle.mjs"), "--out", join(home, "out")], { env: { ...process.env, HOME: home }, encoding: "utf8" });
      expect(built.stderr).toContain("isn't the Node that node-pin.json names");
      expect([built.status, existsSync(join(home, "out"))]).toEqual([1, false]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  const services: Service[] = [];
  const service = (port: number) => {
    const s = new Service(port);
    services.push(s);
    return s;
  };
  const pids = (app = APP) => {
    try {
      return execFileSync("pgrep", ["-f", join(app, "Contents/MacOS/Docsworth")], { encoding: "utf8" }).trim().split("\n").map(Number);
    } catch {
      return [];
    }
  };
  // In the background, so as not to take the keyboard from whoever is at this Mac.
  const open = (app: string, s: Service, ...how: string[]) => execFileSync("open", ["-g", "-n", ...how, ...Object.entries(s.env).flatMap(([k, v]) => ["--env", `${k}=${v}`]), app], { timeout: 60_000 });
  /** Asks macOS to do something with an app that's running, such as `hide` it. */
  const have = (app: string, what: string) => execFileSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pids(app)[0]}).${what}`]);
  const calls = (s: Service) => s.audit().filter((e) => String((e as Record<string, unknown>).tool ?? "").startsWith("ui_")).length;
  afterEach(async () => {
    for (const pid of [...pids(), ...pids(BESIDE)]) process.kill(pid, "SIGKILL");
    await Promise.all(services.splice(0).map((s) => s.remove()));
  }, 60_000);

  it("opens on this Mac's service, connected, with its own Node and CLI, and is still connected when quit and opened again", { timeout: 170_000 }, async () => {
    const s = service(4961);
    await s.install();
    const codesUsed = () => s.logText().split("the link it opened was claimed").length - 1;
    const opens = async () => {
      const before = calls(s);
      open(APP, s);
      await expect.poll(() => calls(s), { timeout: 60_000, interval: 200 }).toBeGreaterThan(before);
      expect(pids()).toHaveLength(1);
    };
    await opens();
    expect(codesUsed()).toBe(1);
    // A second copy leaves the data they'd share to the first: it ends by itself, which `-W` waits for.
    const first = pids();
    open(APP, s, "-W");
    expect(pids()).toEqual(first);
    // It keeps which server it was on once its page has said it's connected, which it asks each second.
    await new Promise((done) => setTimeout(done, 3000));
    // As its Quit menu does.
    have(APP, "terminate");
    await expect.poll(() => pids(), { timeout: 20_000, interval: 200 }).toEqual([]);
    await opens();
    expect(codesUsed()).toBe(1);
  });

  // R9. A slowed app cuts its page off late: on a busy Mac, half a second after another program could take the port.
  // A CI runner's macOS hadn't slowed one after 150 s, so there only `service-ends` looks, at whether the app asked.
  it.skipIf(process.env.CI)("isn't slowed by macOS once it's hidden, as an app with no page of this Mac's is", { timeout: 240_000 }, async () => {
    const [s, none] = [service(4962), service(4963)];
    await s.install();
    open(APP, s);
    open(BESIDE, none); // on the first question
    await expect.poll(() => calls(s), { timeout: 60_000, interval: 200 }).toBeGreaterThan(0);
    /** The main thread's, 46 or 47 for an app on screen. */
    const priority = (app: string) => Number(/ (\d+)[A-Z]? +\d+:\d\d\.\d\d /.exec(execFileSync("ps", ["-M", "-p", String(pids(app)[0])], { encoding: "utf8" }))![1]);
    expect([priority(APP), priority(BESIDE)].every((p) => p > 4)).toBe(true);
    for (const app of [APP, BESIDE]) have(app, "hide");
    // Each when macOS gets to it: 43 to 73 s later when measured, either one first.
    const slowed = new Promise((done) => setTimeout(done, 90_000));
    // If it never slows this one, this Mac can't show that the other is spared.
    await expect.poll(() => priority(BESIDE), { timeout: 150_000, interval: 1000, message: "macOS slows a hidden app" }).toBe(4);
    await slowed;
    expect(priority(APP)).toBeGreaterThan(4);
  });
});
