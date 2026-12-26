import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { startServer } from "../src/core/serve/server.js";
import { ServiceClient, ServiceUnreachable } from "../src/core/service/client.js";
import { Launchd, managerFor, type Run, Systemd } from "../src/core/service/manager.js";
import { registryPath, serviceStateDir, writeAtomic } from "../src/core/service/paths.js";
import { addRepo, pageLinkAt, privacyProtected, readRegistry, removeRepo, setPort } from "../src/core/service/registry.js";
import { appAround, findOnPath, heldPort, launchdPlist, recordedCommand, serviceEnv, serviceName, SOCKET_ON_STDIN, systemdUnit, unitEnv } from "../src/core/service/unit.js";
import { copyAcme, fixedIdentity, NOW } from "./helpers.js";

// The login service's pieces (R1, R8–R11, R7's proof): the registry, the unit files and their
// environment, the service managers' commands, and the CLI's client.

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmp(prefix = "docsworth-svc-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function acme(): string {
  const a = copyAcme();
  cleanups.push(a.cleanup);
  return a.root;
}

const envAt = (dir: string): NodeJS.ProcessEnv => ({ HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state") });

describe("writing a file whole (the team's people file, the unit)", () => {
  // A write may take only part of what it's given, as when a disk fills: at most 20 bytes a call.
  const short = (fd: number, buf: Buffer, off: number, len: number) => writeSync(fd, buf, off, Math.min(len, 20));

  it("goes on from where a short write stopped, so the file holds all of it", () => {
    const file = join(tmp(), "people.json");
    const text = `${JSON.stringify({ v: 1, tokens: [], invites: [], pad: "x".repeat(200) })}\n`;
    writeAtomic(file, text, 0o600, short);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("leaves the file as it was when a write stops making progress, and no temporary file", () => {
    const dir = tmp();
    const file = join(dir, "people.json");
    writeFileSync(file, "before\n", { mode: 0o600 });
    let calls = 0;
    const stalls = (fd: number, buf: Buffer, off: number, len: number) => (calls++ ? 0 : short(fd, buf, off, len));
    expect(() => writeAtomic(file, "x".repeat(100), 0o600, stalls)).toThrow("write made no progress");
    expect(readFileSync(file, "utf8")).toBe("before\n");
    expect(readdirSync(dir)).toEqual(["people.json"]);
  });
});

describe("the registry (R1, R3)", () => {
  it("adds a repo by its directory's name, in a file a person can read, private to the user", () => {
    const env = envAt(tmp());
    const root = acme();
    const r = addRepo(root, { env });
    expect(r).toEqual({ name: root.split("/").at(-1)!.toLowerCase().replace(/[^a-z0-9]+/g, "-"), path: root });
    expect(readRegistry(env)).toEqual({ file: registryPath(env), port: 4747, repos: [r] });
    const text = readFileSync(registryPath(env), "utf8");
    expect(text).toMatch(/^# The knowledge repos the Docsworth login service serves, and its port\./);
    expect(statSync(registryPath(env)).mode & 0o777).toBe(0o600);
  });

  it("refuses a directory that isn't a knowledge repo, one already there, and a name taken", () => {
    const env = envAt(tmp());
    const root = acme();
    const empty = tmp();
    expect(() => addRepo(empty, { env })).toThrow(`${empty} isn't a knowledge repo Docsworth can load:`);
    addRepo(root, { env, name: "kb" });
    expect(() => addRepo(root, { env })).toThrow(`${root} is registered already, as kb`);
    const link = join(tmp(), "via-link");
    symlinkSync(root, link);
    expect(() => addRepo(link, { env })).toThrow(`${link} is registered already, as kb`);
    expect(() => addRepo(acme(), { env, name: "kb" })).toThrow("a repo named kb is registered already: give this one another with --name");
    expect(() => addRepo(acme(), { env, name: "Not OK" })).toThrow("Not OK isn't a name: use lowercase letters, digits and hyphens, at most 40");
  });

  it("keeps a person's comments through add and remove, and removes by name or path", () => {
    const env = envAt(tmp());
    const [a, b] = [acme(), acme()];
    mkdirSync(join(env.XDG_CONFIG_HOME!, "docsworth"), { recursive: true });
    writeFileSync(registryPath(env), `# mine\nport: 4800 # not 4747\nrepos:\n  # the main one\n  - path: ${a}\n    name: main\n`);
    addRepo(b, { env, name: "second" });
    expect(readRegistry(env).repos.map((r) => r.name)).toEqual(["main", "second"]);
    expect(removeRepo("main", env)).toEqual({ name: "main", path: a });
    expect(removeRepo(b, env)).toEqual({ name: "second", path: b });
    const text = readFileSync(registryPath(env), "utf8");
    expect(text).toContain("# mine");
    expect(text).toContain("# not 4747");
    expect(readRegistry(env)).toMatchObject({ port: 4800, repos: [] });
    expect(() => removeRepo("main", env)).toThrow("no repo named or at main is registered (see docsworth service status)");
  });

  it("gives a page's address where the service serves its folder, through a link to it too, and none otherwise", () => {
    const dir = mkdtempSync(join(tmpdir(), "docsworth-page-link-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const env = { XDG_CONFIG_HOME: join(dir, "config") };
    const kb = join(dir, "kb");
    mkdirSync(kb);
    symlinkSync(kb, join(dir, "link"));
    const registry = (text: string) => writeAtomic(registryPath(env), text, 0o600);
    expect(pageLinkAt(kb, "rb-x", env)).toBeNull(); // no registry
    const served = `port: 4800\nrepos:\n  - path: ${kb}\n    name: main\n`;
    registry(served);
    expect([kb, join(dir, "link"), dir].map((d) => pageLinkAt(d, "rb-x", env))).toEqual(["http://127.0.0.1:4800/r/main/p/rb-x", "http://127.0.0.1:4800/r/main/p/rb-x", null]);
    registry(`${served}team:\n  origin: https://docs.example.com\n`);
    expect(pageLinkAt(kb, "rb-x", env)).toBeNull();
    registry("repos: [");
    expect(pageLinkAt(kb, "rb-x", env)).toBeNull();
  });

  it("refuses a registry the service couldn't serve, naming the file", () => {
    const env = envAt(tmp());
    mkdirSync(join(env.XDG_CONFIG_HOME!, "docsworth"), { recursive: true });
    const file = registryPath(env);
    const cases: [string, string][] = [
      ["port: 99999\n", "port must be a port number, 1 to 65535"],
      ["repos:\n  - path: relative/kb\n", "repos[0].path must be an absolute path"],
      ["repos:\n  - path: /a/kb\n  - path: /b/kb\n", "two repos are named kb; give one a name of its own"],
      ["repos:\n  - path: /a/kb\n    name: A!\n", "repos[0].name must be lowercase letters, digits and hyphens, at most 40"],
      ["repos: [\n", "isn't valid YAML"],
    ];
    for (const [text, why] of cases) {
      writeFileSync(file, text);
      expect(() => readRegistry(env)).toThrow(`${file}${why.startsWith("isn't") ? " " : ": "}${why}`);
    }
    writeFileSync(file, "repos: []\n");
    setPort(4799, env);
    expect(readRegistry(env).port).toBe(4799);
  });

  it("reads a team section: its origin, and the defaults for a token's idle days and an invite's hours", () => {
    const env = envAt(tmp());
    mkdirSync(join(env.XDG_CONFIG_HOME!, "docsworth"), { recursive: true });
    const file = registryPath(env);
    writeFileSync(file, "repos: []\nteam:\n  origin: https://docs.example.com\n");
    expect(readRegistry(env).team).toEqual({ origin: "https://docs.example.com", host: "docs.example.com", tokenIdleDays: 90, inviteHours: 24 });
    // A port stays in the host the browser names; the default port, and a trailing slash, go.
    writeFileSync(file, "team:\n  origin: https://kb.tail1234.ts.net:8443/\n  token_idle_days: 30\n  invite_hours: 72\n");
    expect(readRegistry(env).team).toEqual({ origin: "https://kb.tail1234.ts.net:8443", host: "kb.tail1234.ts.net:8443", tokenIdleDays: 30, inviteHours: 72 });
    writeFileSync(file, "team:\n  origin: https://docs.example.com:443\n");
    expect(readRegistry(env).team).toMatchObject({ origin: "https://docs.example.com", host: "docs.example.com" });
    // Without one, local mode: no team at all.
    writeFileSync(file, "repos: []\n");
    expect(readRegistry(env)).not.toHaveProperty("team");
  });

  it("refuses a team section the service couldn't serve safely, naming the setting", () => {
    const env = envAt(tmp());
    mkdirSync(join(env.XDG_CONFIG_HOME!, "docsworth"), { recursive: true });
    const file = registryPath(env);
    const origin = "team.origin must be an https:// address with nothing after the host and port (no path, query, fragment or credentials), like https://docs.example.com";
    const cases: [string, string][] = [
      ["team: yes\n", "team must be a mapping with an origin"],
      ["team:\n  token_idle_days: 3\n", origin],
      ["team:\n  origin: http://docs.example.com\n", origin],
      ["team:\n  origin: https://docs.example.com/wiki\n", origin],
      ["team:\n  origin: https://docs.example.com/?a=1\n", origin],
      ["team:\n  origin: https://docs.example.com/#x\n", origin],
      // An empty query or fragment parses to nothing, but isn't the origin as written.
      ["team:\n  origin: https://docs.example.com/?\n", origin],
      ["team:\n  origin: \"https://docs.example.com#\"\n", origin],
      ["team:\n  origin: https://me:pw@docs.example.com\n", origin],
      ["team:\n  origin: not a url\n", origin],
      ["team:\n  origin: https://docs.example.com\n  token_idle_days: 0\n", "team.token_idle_days must be a whole number of days, 1 to 3650"],
      ["team:\n  origin: https://docs.example.com\n  token_idle_days: 2.5\n", "team.token_idle_days must be a whole number of days, 1 to 3650"],
      ["team:\n  origin: https://docs.example.com\n  invite_hours: 169\n", "team.invite_hours must be a whole number of hours, 1 to 168"],
    ];
    for (const [text, why] of cases) {
      writeFileSync(file, text);
      expect(() => readRegistry(env)).toThrow(`${file}: ${why}`);
    }
  });

  it("knows the folders macOS keeps background services out of", () => {
    expect(["/u/Documents/kb", "/u/Desktop", "/u/Downloads/x", "/u/Library/Mobile Documents/kb", "/u/repos/kb", "/u/Documentsx"].map((p) => privacyProtected(p, "/u"))).toEqual([true, true, true, true, false, false]);
  });
});

describe("the unit (R8–R11)", () => {
  const HOSTILE = `/opt/a b/%p \${USER} $HOME "q" 'a' \\back &<>/node`;

  it("names the service docsworth, or what DOCSWORTH_SERVICE_NAME says", () => {
    expect(serviceName({})).toBe("docsworth");
    expect(serviceName({ DOCSWORTH_SERVICE_NAME: "docsworth.test-1" })).toBe("docsworth.test-1");
    expect(() => serviceName({ DOCSWORTH_SERVICE_NAME: "../evil" })).toThrow("DOCSWORTH_SERVICE_NAME must be lowercase letters, digits, dots and hyphens, at most 64");
  });

  it("carries PATH and the XDG directories, never a token or the pin variable, and says so", () => {
    const shell = { XDG_STATE_HOME: "/s", XDG_CONFIG_HOME: "/c", DOCSWORTH_GITHUB_API_URL: "https://ghe/api/v3", GITHUB_TOKEN: "ghp_secret", GH_TOKEN: "gho_secret", DOCSWORTH_GITHUB_USER: "bob", HOME: "/h", OTHER: "x" };
    const { vars, warnings } = unitEnv(shell, { node: "/n/bin/node", gh: "/opt/homebrew/bin/gh" });
    expect(vars).toEqual({ PATH: "/n/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin", XDG_CONFIG_HOME: "/c", XDG_STATE_HOME: "/s", DOCSWORTH_GITHUB_API_URL: "https://ghe/api/v3" });
    expect(warnings).toEqual([
      "GITHUB_TOKEN and GH_TOKEN are set here, but the service won't use them: it asks gh for each GitHub repo's token",
      "DOCSWORTH_GITHUB_USER is set here, but the service ignores it: each repo's own pin applies (`git config docsworth.githubUser <login>` in the repo)",
    ]);
    expect(unitEnv({}, { node: "/usr/bin/node", gh: null })).toEqual({ vars: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, warnings: [] });
    expect(serviceEnv(shell)).toEqual({ XDG_STATE_HOME: "/s", XDG_CONFIG_HOME: "/c", DOCSWORTH_GITHUB_API_URL: "https://ghe/api/v3", HOME: "/h", OTHER: "x" });
  });

  it("from inside the Mac app, always looks where Homebrew installs, before the system only when its git doesn't work", () => {
    const [node, sys] = ["/A.app/Contents/Helpers/node", "/usr/bin:/bin:/usr/sbin:/sbin"];
    const path = (found: Parameters<typeof unitEnv>[1]) => unitEnv({}, found).vars.PATH;
    expect(path({ node, gh: null, app: { systemGit: true } })).toBe(`/A.app/Contents/Helpers:${sys}:/opt/homebrew/bin:/usr/local/bin`);
    expect(path({ node, gh: null, app: { systemGit: false } })).toBe(`/A.app/Contents/Helpers:/opt/homebrew/bin:/usr/local/bin:${sys}`);
    expect(path({ node, gh: "/opt/homebrew/bin/gh", app: { systemGit: true } })).toBe(`/A.app/Contents/Helpers:/opt/homebrew/bin:${sys}:/usr/local/bin`);
  });

  it("knows the app a CLI is inside by the app's own Info.plist, and that one from npm is in none", () => {
    const dir = tmp();
    const app = join(dir, "Docs & Worth.app");
    mkdirSync(join(app, "Contents/Resources/cli/dist"), { recursive: true });
    const cli = join(app, "Contents/Resources/cli/dist/cli.js");
    expect(appAround(cli)).toBeNull(); // no Info.plist to say which
    writeFileSync(join(app, "Contents/Info.plist"), "<plist><dict><key>CFBundleName</key><string>Docsworth</string><key>CFBundleIdentifier</key>\n\t<string>com.example.docs</string></dict></plist>");
    expect(appAround(cli)).toBe("com.example.docs");
    for (const outside of ["/opt/homebrew/lib/node_modules/@docsworth/cli/dist/cli.js", join(app, "dist/cli.js"), join(dir, "Docs.application/Contents/dist/cli.js")]) expect(appAround(outside), outside).toBeNull();
  });

  it("names the app in the property list, and nothing where there's none", () => {
    const spec = { name: "docsworth", node: "/n/node", cli: "/x/cli.js", env: { PATH: "/usr/bin" }, port: 4747 };
    const named = launchdPlist({ ...spec, app: "com.example.docs" });
    expect(named).toContain("\t<key>AssociatedBundleIdentifiers</key>\n\t<array>\n\t\t<string>com.example.docs</string>\n\t</array>\n");
    expect(recordedCommand(named, "launchd")).toEqual({ node: "/n/node", cli: "/x/cli.js", path: "/usr/bin" });
    expect(named.replace(/\t<key>AssociatedBundleIdentifiers<\/key>\n\t<array>\n.*\n\t<\/array>\n/, "")).toBe(launchdPlist(spec));
  });

  it("writes a property list that keeps every path as it is", () => {
    const text = launchdPlist({ name: "docsworth", node: HOSTILE, cli: "/x/dist/cli.js", env: { PATH: `${HOSTILE}:/usr/bin` }, log: "/h/Library/Logs/docsworth/docsworth.log" });
    expect(text).toContain("<key>Label</key>\n\t<string>docsworth</string>");
    expect(text).toContain("<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>");
    expect(text).toContain("&lt;&gt;");
    expect(recordedCommand(text, "launchd")).toEqual({ node: HOSTILE, cli: "/x/dist/cli.js", path: `${HOSTILE}:/usr/bin` });
  });

  it("has launchd open the port and hand it over, and tells the server so; without a port, as it was", () => {
    const spec = { name: "docsworth", node: "/n/node", cli: "/x/cli.js", env: { PATH: "/usr/bin" }, log: "/h/docsworth.log" };
    const text = launchdPlist({ ...spec, port: 4800 });
    // On 127.0.0.1 only, as the server listens itself.
    expect(text).toContain(
      "<key>Sockets</key>\n\t<dict>\n\t\t<key>Listeners</key>\n\t\t<dict>\n\t\t\t<key>SockNodeName</key>\n\t\t\t<string>127.0.0.1</string>\n\t\t\t<key>SockServiceName</key>\n\t\t\t<string>4800</string>\n\t\t\t<key>SockFamily</key>\n\t\t\t<string>IPv4</string>",
    );
    expect(text).toContain("<key>inetdCompatibility</key>\n\t<dict>\n\t\t<key>Wait</key>\n\t\t<true/>\n\t</dict>");
    expect(text).toContain(`<key>${SOCKET_ON_STDIN}</key>\n\t\t<string>1</string>`);
    expect([heldPort(text), recordedCommand(text, "launchd")]).toEqual([4800, { node: "/n/node", cli: "/x/cli.js", path: "/usr/bin" }]);

    const before = launchdPlist(spec);
    expect(before).not.toMatch(/Sockets|inetdCompatibility|DOCSWORTH_/);
    expect(heldPort(before)).toBeNull();
    // systemd's is unchanged: nothing holds the port there.
    const systemd = systemdUnit({ ...spec, port: 4800 });
    expect(systemd).toBe(systemdUnit(spec));
    expect(heldPort(systemd)).toBeNull();
  });

  it("writes a systemd unit whose % and $ systemd can't expand, and reads it back", () => {
    const text = systemdUnit({ name: "docsworth", node: HOSTILE, cli: "/x/%h/cli.js", env: { PATH: `${HOSTILE}:/usr/bin` } });
    const exec = /^ExecStart=(.*)$/m.exec(text)![1]!;
    expect(exec).toBe(`"/opt/a b/%%p $\${USER} $$HOME \\"q\\" 'a' \\\\back &<>/node" "/x/%%h/cli.js" "service" "run"`);
    expect(text).toContain(`Environment="PATH=/opt/a b/%%p \${USER} $HOME \\"q\\" 'a' \\\\back &<>/node:/usr/bin"`);
    expect(exec.replace(/%%|\$\$/g, "")).not.toMatch(/[%$]/); // no specifier or variable left
    expect(recordedCommand(text, "systemd")).toEqual({ node: HOSTILE, cli: "/x/%h/cli.js", path: `${HOSTILE}:/usr/bin` });
    expect(text).toContain("Restart=on-failure\nRestartSec=30");
    expect(text).toContain("WantedBy=default.target");
  });

  it("refuses a line break or NUL in any value", () => {
    for (const bad of ["/a\nb", "/a\rb", "/a\0b"]) {
      expect(() => launchdPlist({ name: "d", node: bad, cli: "/c", env: {} })).toThrow("node's path holds a line break or NUL");
      expect(() => systemdUnit({ name: "d", node: "/n", cli: "/c", env: { PATH: bad } })).toThrow("PATH holds a line break or NUL");
    }
  });

  it("finds a command on PATH, executable files only", () => {
    const dir = tmp();
    writeFileSync(join(dir, "gh"), "#!/bin/sh\n", { mode: 0o644 });
    expect(findOnPath("gh", dir)).toBeNull();
    chmodSync(join(dir, "gh"), 0o755);
    expect(findOnPath("gh", `/nowhere:${dir}`)).toBe(join(dir, "gh"));
  });
});

describe("the service managers (R8, R9)", () => {
  function fakeRun(answers: Record<string, { status: number | null; stdout?: string; stderr?: string }[]> = {}) {
    const calls: string[] = [];
    const run: Run = (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      const key = Object.keys(answers).find((k) => line.startsWith(k));
      const a = key ? (answers[key]!.length > 1 ? answers[key]!.shift()! : answers[key]![0]!) : { status: 0 };
      return { status: a.status, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
    };
    return { run, calls };
  }

  it("launchd: writes the agent, boots out the old one, and bootstraps, trying again while launchd is busy", () => {
    const home = tmp();
    const { run, calls } = fakeRun({ "launchctl bootstrap": [{ status: 5, stderr: "Bootstrap failed: 5: Input/output error" }, { status: 5 }, { status: 0 }] });
    const slept: number[] = [];
    const m = new Launchd("docsworth", home, 501, run, (ms) => slept.push(ms));
    m.install("<plist/>");
    const plist = join(home, "Library/LaunchAgents/docsworth.plist");
    expect(readFileSync(plist, "utf8")).toBe("<plist/>");
    expect(statSync(plist).mode & 0o777).toBe(0o644);
    expect(calls).toEqual(["launchctl bootout gui/501/docsworth", ...Array(3).fill(`launchctl bootstrap gui/501 ${plist}`)]);
    expect(slept).toEqual([200, 200]);
    expect(m.logs).toBe(join(home, "Library/Logs/docsworth/docsworth.log"));
  });

  it("launchd: restarts in place, or unloads and loads the unit as it is", () => {
    const home = tmp();
    const { run, calls } = fakeRun({ "launchctl bootstrap": [{ status: 0 }, { status: 5 }, { status: 0 }] });
    const m = new Launchd("docsworth", home, 501, run, () => undefined);
    m.install("<plist/>");
    calls.length = 0;
    m.restart();
    expect(calls).toEqual(["launchctl kickstart -k gui/501/docsworth"]);
    calls.length = 0;
    m.reload();
    const plist = join(home, "Library/LaunchAgents/docsworth.plist");
    expect(calls).toEqual(["launchctl bootout gui/501/docsworth", ...Array(2).fill(`launchctl bootstrap gui/501 ${plist}`)]);
    expect(readFileSync(plist, "utf8")).toBe("<plist/>");
  });

  it("launchd: waits for as long as the old one is still ending, up to half a minute, and no longer than a second for anything else", () => {
    const busy = { status: 5, stderr: "Bootstrap failed: 5: Input/output error" };
    const install = (refusals: number, ending: number) => {
      const { run } = fakeRun({
        "launchctl bootstrap": [...Array(refusals).fill(busy), { status: 0 }],
        "launchctl print": [...Array(ending).fill({ status: 0, stdout: "\tstate = SIGTERMed\n" }), { status: 113 }],
      });
      let slept = 0;
      const m = new Launchd("docsworth", tmp(), 501, run, (ms) => void (slept += ms));
      try {
        m.install("<plist/>");
      } catch (err) {
        return [slept, (err as Error).message];
      }
      return [slept, "started"];
    };
    expect(install(60, 60)).toEqual([12_000, "started"]);
    // Gone between the last try and asking after it: tried once more.
    expect(install(5, 0)).toEqual([800, "started"]);
    expect(install(60, 0)).toEqual([800, "launchctl couldn't start the service: Bootstrap failed: 5: Input/output error"]);
    expect(install(1000, 1000)).toEqual([29_800, "launchctl couldn't start the service: Bootstrap failed: 5: Input/output error"]);
  });

  it("launchd: says what launchctl said when it never starts", () => {
    const { run } = fakeRun({ "launchctl bootstrap": [{ status: 5, stderr: "Bootstrap failed: 5: Input/output error\nmore" }] });
    const m = new Launchd("docsworth", tmp(), 501, run, () => undefined);
    expect(() => m.install("<plist/>")).toThrow("launchctl couldn't start the service: Bootstrap failed: 5: Input/output error");
  });

  it("launchd: reads its state from launchctl print, and uninstalls", () => {
    const home = tmp();
    const printed = "gui/501/docsworth = {\n\tactive count = 1\n\tstate = running\n\n\tprogram = /n/node\n\tpid = 4242\n}\n";
    const { run, calls } = fakeRun({ "launchctl print": [{ status: 0, stdout: printed }] });
    const m = new Launchd("docsworth", home, 501, run, () => undefined);
    expect(m.state()).toEqual({ installed: false, loaded: true, running: true, pid: 4242 });
    m.install("<plist/>");
    expect(m.uninstall()).toBe(true);
    expect(m.unitText()).toBeNull();
    expect(calls.at(-1)).toBe("launchctl bootout gui/501/docsworth");
    const gone = new Launchd("docsworth", tmp(), 501, fakeRun({ "launchctl bootout": [{ status: 3 }], "launchctl print": [{ status: 113 }] }).run);
    expect(gone.uninstall()).toBe(false);
    expect(gone.state()).toEqual({ installed: false, loaded: false, running: false, pid: null });
  });

  it("launchd: a launchctl that never answers isn't a service that isn't loaded", () => {
    const m = new Launchd("docsworth", tmp(), 501, fakeRun({ "launchctl print": [{ status: null, stderr: "spawnSync launchctl ETIMEDOUT" }] }).run, () => undefined);
    expect(() => m.state()).toThrow("launchctl didn't answer: spawnSync launchctl ETIMEDOUT");
  });

  it("launchd: uninstall keeps the agent when launchctl won't say whether it's still loaded", () => {
    const m = new Launchd("docsworth", tmp(), 501, fakeRun({ "launchctl bootout": [{ status: null, stderr: "ETIMEDOUT" }], "launchctl print": [{ status: null }] }).run, () => undefined);
    m.install("<plist/>");
    expect(() => m.uninstall()).toThrow("launchctl couldn't stop the service: ETIMEDOUT");
    expect(m.unitText()).toBe("<plist/>");
  });

  it("systemd: writes the user unit, reloads, enables and restarts it; reads its state", () => {
    const env = envAt(tmp());
    const { run, calls } = fakeRun({ "systemctl --user show": [{ status: 0, stdout: "LoadState=loaded\nActiveState=active\nMainPID=77\n" }] });
    const m = new Systemd("docsworth", env, run);
    m.install("[Unit]\n");
    expect(readFileSync(join(env.XDG_CONFIG_HOME!, "systemd/user/docsworth.service"), "utf8")).toBe("[Unit]\n");
    expect(calls).toEqual(["systemctl --user daemon-reload", "systemctl --user enable docsworth.service", "systemctl --user restart docsworth.service"]);
    expect(m.state()).toEqual({ installed: true, loaded: true, running: true, pid: 77 });
    expect(m.uninstall()).toBe(true);
    expect(calls.slice(-2)).toEqual(["systemctl --user disable --now docsworth.service", "systemctl --user daemon-reload"]);
    expect(m.logs).toBe("journalctl --user -u docsworth.service");
  });

  it("doesn't remove a unit whose service it couldn't stop, and says why", () => {
    const home = tmp();
    const stuck = new Launchd("docsworth", home, 501, fakeRun({ "launchctl bootout": [{ status: 5, stderr: "Boot-out failed: 5: Input/output error" }], "launchctl print": [{ status: 0, stdout: "state = running" }] }).run, () => undefined);
    stuck.install("<plist/>");
    expect(() => stuck.uninstall()).toThrow("launchctl couldn't stop the service: Boot-out failed: 5: Input/output error");
    expect(stuck.unitText()).toBe("<plist/>");

    const env = envAt(tmp());
    const sd = new Systemd("docsworth", env, fakeRun({ "systemctl --user disable": [{ status: 1, stderr: "Failed to connect to bus" }] }).run);
    sd.install("[Unit]\n");
    expect(() => sd.uninstall()).toThrow("systemctl --user disable --now docsworth.service failed: Failed to connect to bus");
    expect(sd.unitText()).toBe("[Unit]\n");
  });

  it("systemd: says which command failed", () => {
    const m = new Systemd("docsworth", envAt(tmp()), fakeRun({ "systemctl --user enable": [{ status: 1, stderr: "Failed to connect to bus" }] }).run);
    expect(() => m.install("[Unit]\n")).toThrow("systemctl --user enable docsworth.service failed: Failed to connect to bus");
  });

  it("is refused where there's neither", () => {
    expect(() => managerFor("win32", {})).toThrow("the login service needs launchd (macOS) or systemd (Linux); here, run `docsworth serve <dir>` instead");
  });
});

describe("the CLI's client: a proof before the token (R7)", () => {
  const TOKEN = "s".repeat(43);

  async function realServer() {
    const root = acme();
    const s = await startServer({ root, identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY, audit: null, includeQueries: false, now: () => NOW, port: 0, token: TOKEN, extensions: new Set(), webRoot: null, log: () => {} });
    cleanups.push(() => s.close());
    return s;
  }

  it("talks to the service that holds its token", async () => {
    const s = await realServer();
    const c = new ServiceClient(s.port, TOKEN);
    expect(await c.prove()).toBe("ok");
    expect((await c.state()).repos.map((r) => r.state)).toEqual(["ready"]);
    expect((await c.state()).portHeld).toBeNull(); // nothing told this one to expect a socket
    expect(await c.issueCode()).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("sends nothing carrying the token to a server that can't prove it holds it", async () => {
    const seen: (string | undefined)[] = [];
    const impostor = createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ proof: "p".repeat(43), repos: [], code: "c".repeat(22) }));
    });
    await new Promise<void>((r) => impostor.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => impostor.close(() => r())));
    const port = (impostor.address() as AddressInfo).port;
    const c = new ServiceClient(port, TOKEN);
    await expect(c.state()).rejects.toThrow(`something on port ${port} answers, but isn't the Docsworth service with this token`);
    await expect(c.issueCode()).rejects.toThrow("isn't the Docsworth service with this token");
    expect(seen).toEqual([undefined]); // the proof's request alone, without the token

    const wrong = await realServer();
    await expect(new ServiceClient(wrong.port, "w".repeat(43)).state()).rejects.toThrow("isn't the Docsworth service with this token");
  });

  it("says when nothing answers", async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    await expect(new ServiceClient(port, TOKEN).state()).rejects.toBeInstanceOf(ServiceUnreachable);
  });

  it("keeps the token in the state directory's service folder", () => {
    expect(serviceStateDir({ XDG_STATE_HOME: "/s" })).toBe("/s/docsworth/service");
  });
});
