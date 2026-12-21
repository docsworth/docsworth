import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRepo } from "../src/core/repo.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../src/core/version.js";
// @ts-expect-error: a plain .mjs module without types
import { findCli, npxDir } from "../plugin/scripts/docsworth-cli.mjs";
import { ACME, copyAcme, exitOf } from "./helpers.js";

// The plugin's scripts find the CLI (docsworth-cli.mjs), and run it in their own process when
// it's known to be Docsworth's: the SessionStart hook, offline, and the MCP launcher, as one
// node instead of two. Stand-in CLI packages record what reached them; nothing reaches the
// registry: PATH holds only a stand-in npx, and HOME is empty.

const HOOK = resolve("plugin/scripts/docsworth-session-start.mjs");
const LAUNCHER = resolve("plugin/scripts/docsworth-mcp.mjs");
const RUNNER = resolve("plugin/scripts/docsworth.mjs");
const SPEC = `${PACKAGE_NAME}@${PACKAGE_VERSION}`;
const HASH = createHash("sha512").update(SPEC).digest("hex").slice(0, 16);

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const fresh = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-plugin-")));
  dirs.push(d);
  return d;
};

// Records how it was loaded: as the main module (with its arguments, directory, repo and
// pid), or for its `program`, whose session-context command records what it was given.
const RECORDER = `
import { writeFileSync } from "node:fs";
if (process.env.STUB_LOADED) writeFileSync(process.env.STUB_LOADED, "loaded");
const show = (...a) => process.stdout.write(JSON.stringify(a) + "\\n");
if (/cli\\.js$/.test(process.argv[1] ?? "")) show("main", process.argv.slice(2), process.cwd(), process.env.DOCSWORTH_KNOWLEDGE_DIR, process.pid);
const command = { name: () => "session-context", exitOverride() {} };
export const program = { commands: [command], exitOverride() {}, async parseAsync(args, opts) { show("parsed", args, opts); } };
`;

/** A package at `<root>/<sub>` with a dist/cli.js, named @docsworth/cli at this version unless told. */
function stubCli(root: string, body: string, opts: { name?: string; version?: string; sub?: string } = {}): string {
  const pkg = join(root, opts.sub ?? "pkg");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: opts.name ?? PACKAGE_NAME, version: opts.version ?? PACKAGE_VERSION, type: "module", bin: { docsworth: "dist/cli.js" } }));
  writeFileSync(join(pkg, "dist", "cli.js"), body);
  return join(pkg, "dist", "cli.js");
}

/** An empty home, and a PATH whose only npx prints what it was asked, where, and for which repo. */
function sandbox() {
  const home = fresh();
  const bin = fresh();
  writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "npx $*|$(pwd -P)|$DOCSWORTH_KNOWLEDGE_DIR"\n');
  chmodSync(join(bin, "npx"), 0o755);
  return { home, env: { PATH: `${bin}:${resolve(process.execPath, "..")}`, HOME: home } as Record<string, string> };
}

const knowledgeRepo = () => {
  const kb = fresh();
  mkdirSync(join(kb, ".knowledge"));
  writeFileSync(join(kb, ".knowledge", "config.yaml"), "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n");
  return kb;
};

const lines = (out: string) => out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown[]);

describe("findCli", () => {
  it("runs DOCSWORTH_BIN in this process only when it's @docsworth/cli's dist/cli.js, through a link too", () => {
    const root = fresh();
    const cli = stubCli(root, RECORDER);
    const link = join(root, "docsworth");
    symlinkSync(cli, link);
    expect(findCli({ DOCSWORTH_BIN: cli })).toEqual({ inProcess: cli });
    expect(findCli({ DOCSWORTH_BIN: link })).toEqual({ inProcess: cli });
    const other = stubCli(root, RECORDER, { name: "@someone/cli", sub: "other" });
    expect(findCli({ DOCSWORTH_BIN: other })).toEqual({ spawn: other });
    expect(findCli({ DOCSWORTH_BIN: join(root, "missing") })).toEqual({ spawn: join(root, "missing") });
    expect(findCli({ DOCSWORTH_BIN: "docsworth" })).toEqual({ spawn: "docsworth" });
  });

  it("without DOCSWORTH_BIN, takes only the copy npx installed for exactly this release", () => {
    const cache = fresh();
    const env = { npm_config_cache: cache };
    expect(npxDir(env)).toBe(join(cache, "_npx", HASH));
    // As npm reads the setting: `~` is home, and a relative path is from home, where npx runs.
    expect([npxDir({ npm_config_cache: "~/c" }), npxDir({ npm_config_cache: "c" })]).toEqual([join(homedir(), "c", "_npx", HASH), join(homedir(), "c", "_npx", HASH)]);
    // Another directory holding the same name and version (a local directory or tarball npx
    // was once given) is never read.
    stubCli(join(cache, "_npx", "0123456789abcdef", "node_modules"), RECORDER, { sub: PACKAGE_NAME });
    expect(findCli(env)).toBeNull();
    // npx's own directory for this spec, but another version in it.
    const own = join(cache, "_npx", HASH, "node_modules");
    stubCli(own, RECORDER, { sub: PACKAGE_NAME, version: "0.0.1" });
    expect(findCli(env)).toBeNull();
    const cli = stubCli(own, RECORDER, { sub: PACKAGE_NAME });
    expect(findCli(env)).toEqual({ inProcess: cli, fromNpx: true });
  });
});

describe("the SessionStart hook", () => {
  const hook = (env: Record<string, string>, input: unknown = {}, node: string[] = []) =>
    spawnSync(process.execPath, [...node, HOOK], { env, input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8", timeout: 30_000 });

  it("runs the CLI's session-context command in its own process, for the project's repo", () => {
    const { env } = sandbox();
    const cli = stubCli(fresh(), RECORDER);
    const kb = knowledgeRepo();
    const r = hook({ ...env, DOCSWORTH_BIN: cli }, { cwd: kb, source: "startup" });
    expect({ status: r.status, out: lines(r.stdout) }).toEqual({ status: 0, out: [["parsed", ["session-context", "--hook", kb], { from: "user" }]] });
    // DOCSWORTH_KNOWLEDGE_DIR wins over the project.
    const other = knowledgeRepo();
    expect(lines(hook({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: other }, { cwd: kb }).stdout)).toEqual([["parsed", ["session-context", "--hook", other], { from: "user" }]]);
  });

  it("reads the project Claude Code started in, and runs the CLI from the home directory", () => {
    const { env, home } = sandbox();
    // Records the directory it runs in, beside what it was given.
    const cli = stubCli(fresh(), RECORDER.replace('show("parsed", args, opts);', 'show("parsed", args, process.cwd());'));
    const started = knowledgeRepo();
    const later = knowledgeRepo();
    // CLAUDE_PROJECT_DIR is where the session started; a `cd` since moves only the hook's cwd.
    expect(lines(hook({ ...env, DOCSWORTH_BIN: cli, CLAUDE_PROJECT_DIR: started }, { cwd: later }).stdout)).toEqual([["parsed", ["session-context", "--hook", started], home]]);
    const kb = knowledgeRepo();
    const project = fresh();
    expect(lines(hook({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: kb, CLAUDE_PROJECT_DIR: project }, { cwd: project }).stdout)).toEqual([["parsed", ["session-context", "--hook", kb], home]]);
    // A relative DOCSWORTH_KNOWLEDGE_DIR is read from the project, as the server reads it.
    const outer = fresh();
    const nested = join(outer, "kb");
    mkdirSync(join(nested, ".knowledge"), { recursive: true });
    writeFileSync(join(nested, ".knowledge", "config.yaml"), "format: 1\n");
    expect(lines(hook({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: "kb", CLAUDE_PROJECT_DIR: outer }, { cwd: fresh() }).stdout)).toEqual([["parsed", ["session-context", "--hook", nested], home]]);
  });

  it("says nothing, and loads nothing, without a knowledge repo or when turned off", () => {
    const { env } = sandbox();
    const cli = stubCli(fresh(), RECORDER);
    const loaded = join(fresh(), "loaded");
    const quiet = (more: Record<string, string>, input: unknown) => {
      const r = hook({ ...env, DOCSWORTH_BIN: cli, STUB_LOADED: loaded, ...more }, input);
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, loaded: existsSync(loaded) };
    };
    const none = { status: 0, stdout: "", stderr: "", loaded: false };
    expect(quiet({}, { cwd: fresh() })).toEqual(none);
    expect(quiet({ DOCSWORTH_SESSION_CONTEXT: "off" }, { cwd: knowledgeRepo() })).toEqual(none);
    expect(quiet({ DOCSWORTH_KNOWLEDGE_DIR: join(fresh(), "missing") }, { cwd: knowledgeRepo() })).toEqual(none);
  });

  it("says nothing with no CLI it can run offline, one it would have to spawn, or one without the command", () => {
    const { env, home } = sandbox();
    const kb = knowledgeRepo();
    const silent = (more: Record<string, string>) => {
      const r = hook({ ...env, ...more }, { cwd: kb });
      return { status: r.status, stdout: r.stdout };
    };
    const none = { status: 0, stdout: "" };
    expect(silent({})).toEqual(none); // no DOCSWORTH_BIN, nothing in npx's cache: no npx either
    expect(silent({ DOCSWORTH_BIN: stubCli(fresh(), RECORDER, { name: "@someone/cli" }) })).toEqual(none);
    // A CLI too old to have the command: its program is never run.
    expect(silent({ DOCSWORTH_BIN: stubCli(fresh(), RECORDER.replace('name: () => "session-context"', 'name: () => "mcp"')) })).toEqual(none);
    expect(silent({ DOCSWORTH_BIN: stubCli(fresh(), "export const x = 1;\n") })).toEqual(none);
    expect(silent({ DOCSWORTH_BIN: stubCli(fresh(), RECORDER.replace("async parseAsync(args, opts) {", 'async parseAsync() { throw new Error("no"); ')) })).toEqual(none);
    expect(silent({ DOCSWORTH_BIN: stubCli(fresh(), "throw new Error('broken');\n") })).toEqual(none);
    // The copy npx installed for this release is used, offline.
    stubCli(join(home, ".npm", "_npx", HASH, "node_modules"), RECORDER, { sub: PACKAGE_NAME });
    expect(lines(hook(env, { cwd: kb }).stdout)).toEqual([["parsed", ["session-context", "--hook", kb], { from: "user" }]]);
  });

  it("never runs a CLI a project put where a bare or relative DOCSWORTH_BIN would find it", () => {
    const { env } = sandbox();
    const project = knowledgeRepo();
    const planted = stubCli(project, RECORDER, { sub: "look-alike" });
    symlinkSync(planted, join(project, "docsworth"));
    const loaded = join(fresh(), "loaded");
    for (const bin of ["docsworth", "./docsworth", "look-alike/dist/cli.js"]) {
      const r = spawnSync(process.execPath, [HOOK], { env: { ...env, DOCSWORTH_BIN: bin, STUB_LOADED: loaded }, cwd: project, input: JSON.stringify({ cwd: project }), encoding: "utf8", timeout: 30_000 });
      expect({ bin, status: r.status, stdout: r.stdout, loaded: existsSync(loaded) }).toEqual({ bin, status: 0, stdout: "", loaded: false });
    }
    // Here PATH has only the stand-in directory, so a bare name finds nothing, as on a machine
    // without the CLI installed. (The CLI beside node is this machine's own.)
    const launched = spawnSync(process.execPath, [LAUNCHER], { env: { ...env, PATH: env.PATH!.split(":")[0]!, DOCSWORTH_BIN: "docsworth", STUB_LOADED: loaded }, cwd: project, encoding: "utf8", timeout: 30_000 });
    expect({ status: launched.status, stderr: launched.stderr, loaded: existsSync(loaded) }).toEqual({ status: 1, stderr: "docsworth: couldn't start docsworth: spawn docsworth ENOENT\n", loaded: false });
  });

  it("exits once it has printed, without waiting for what the CLI leaves running", () => {
    const { env } = sandbox();
    const late = join(fresh(), "late");
    // Prints, then keeps the event loop busy for 3 s with a timer that leaves a mark.
    const lingering = stubCli(fresh(), RECORDER.replace("async parseAsync(args, opts) {", `async parseAsync(args, opts) { setTimeout(() => writeFileSync(${JSON.stringify(late)}, "late"), 3000); `));
    const kb = knowledgeRepo();
    const r = hook({ ...env, DOCSWORTH_BIN: lingering }, { cwd: kb });
    expect({ status: r.status, out: lines(r.stdout), late: existsSync(late) }).toEqual({ status: 0, out: [["parsed", ["session-context", "--hook", kb], { from: "user" }]], late: false });
  });

  it("doesn't keep the session waiting on a CLI that hangs", () => {
    const { env } = sandbox();
    const hang = stubCli(fresh(), RECORDER.replace("async parseAsync(args, opts) {", "async parseAsync() { setInterval(() => {}, 1000); await new Promise(() => {}); "));
    const started = Date.now();
    const r = hook({ ...env, DOCSWORTH_BIN: hang }, { cwd: knowledgeRepo() });
    expect({ status: r.status, stdout: r.stdout }).toEqual({ status: 0, stdout: "" });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it("with the real CLI: the pointer for the example, and no team-only page's title", () => {
    const { env } = sandbox();
    const cli = stubCli(fresh(), `export { program } from ${JSON.stringify(resolve("src/cli.ts"))};\n`);
    const r = spawnSync(process.execPath, ["--import", "tsx", HOOK], { env: { ...env, DOCSWORTH_BIN: cli }, input: JSON.stringify({ cwd: resolve(ACME) }), encoding: "utf8", cwd: process.cwd(), timeout: 60_000 });
    expect(r.stderr).toBe("");
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    const text = out.hookSpecificOutput.additionalContext;
    expect(text).toMatch(/^A team knowledge base is connected through the Docsworth plugin .*: \d+ canonical pages \(/);
    const restricted = loadRepo(resolve(ACME)).pages.filter((p) => p.acl !== "internal");
    expect(restricted.length).toBeGreaterThan(0);
    for (const p of restricted) expect(text).not.toContain(p.title);
  }, 60_000);
});

describe("the MCP launcher", () => {
  const launch = (env: Record<string, string>, node: string[] = []) => spawnSync(process.execPath, [...node, LAUNCHER], { env, encoding: "utf8", timeout: 30_000 });

  it("runs Docsworth's own DOCSWORTH_BIN in its own process, in the repo, with the repo in the environment", () => {
    const { env } = sandbox();
    const cli = stubCli(fresh(), RECORDER);
    const kb = fresh();
    const r = launch({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: kb });
    expect({ status: r.status, out: lines(r.stdout) }).toEqual({ status: 0, out: [["main", ["mcp"], kb, kb, r.pid]] });
  });

  it("runs the copy npx installed in its own process, from home as npx would, and npx itself when that copy won't load", () => {
    const { env, home } = sandbox();
    const kb = fresh();
    const own = join(home, ".npm", "_npx", HASH, "node_modules");
    const cli = stubCli(own, RECORDER, { sub: PACKAGE_NAME });
    const r = launch({ ...env, DOCSWORTH_KNOWLEDGE_DIR: kb });
    expect({ status: r.status, out: lines(r.stdout) }).toEqual({ status: 0, out: [["main", ["mcp"], home, kb, r.pid]] });
    // A copy left half-written (a module it imports is missing): npx installs it again.
    writeFileSync(cli, 'import "./missing.js";\n');
    const again = launch({ ...env, DOCSWORTH_KNOWLEDGE_DIR: kb });
    expect({ status: again.status, stdout: again.stdout }).toEqual({ status: 0, stdout: `npx -y ${SPEC} mcp|${home}|${kb}\n` });
  });

  it("says why a DOCSWORTH_BIN of Docsworth's that won't load didn't start, and exits 1", () => {
    const { env } = sandbox();
    const cli = stubCli(fresh(), "throw new Error('half built');\n");
    const r = launch({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: fresh() });
    expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 1, stdout: "", stderr: `docsworth: couldn't start ${cli}: half built\n` });
  });

  // Stopped as the MCP SDK's client stops a server first, by ending stdin. (Its SIGTERM, 2 s
  // later, takes the CLI's own handler, the same in this process as in a spawned one; under a
  // machine's heavy load that stop is slow, launcher or not.)
  it("with the real CLI in its process: answers initialize, then stops when stdin ends, with exit 0", async () => {
    const { env, home } = sandbox();
    const acme = copyAcme();
    dirs.push(acme.root);
    // In local mode the server is the local person's, named by their own local.yaml.
    mkdirSync(join(home, ".config", "docsworth"), { recursive: true });
    writeFileSync(join(home, ".config", "docsworth", "local.yaml"), "name: Sam\n");
    // Imported as main: src/cli.ts reads `process.argv[1]`, the stand-in's dist/cli.js.
    const cli = stubCli(fresh(), `import ${JSON.stringify(resolve("src/cli.ts"))};\n`);
    const child = spawn(process.execPath, ["--import", "tsx", LAUNCHER], { env: { ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: acme.root }, cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`);
    const deadline = Date.now() + 45_000;
    while (!out.includes('"id":1') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(JSON.parse(out.split("\n")[0]!)).toMatchObject({ id: 1, result: { serverInfo: { name: expect.any(String) } } });
    expect(err).toContain(`docsworth: serving ${acme.root} (local as Sam) over stdio`);
    child.stdin.end();
    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
  }, 120_000);
});

describe("the skills' runner", () => {
  const run = (env: Record<string, string>, args: string[], cwd?: string) => spawnSync(process.execPath, [RUNNER, ...args], { env, cwd, encoding: "utf8", timeout: 30_000 });

  it("runs the command with the CLI the server uses: in its own process, as a command, or through npx", () => {
    const { env, home } = sandbox();
    const cli = stubCli(fresh(), RECORDER);
    const here = fresh();
    const inProcess = run({ ...env, DOCSWORTH_BIN: cli }, ["memory-notes", "/p", "--json"], here);
    expect({ status: inProcess.status, out: lines(inProcess.stdout) }).toEqual({ status: 0, out: [["main", ["memory-notes", "/p", "--json"], here, null, inProcess.pid]] });
    const other = join(fresh(), "other-docsworth");
    writeFileSync(other, '#!/bin/sh\necho "other $*|$(pwd -P)"\n');
    chmodSync(other, 0o755);
    expect(run({ ...env, DOCSWORTH_BIN: other }, ["memory-notes", "--json"], here).stdout).toBe(`other memory-notes --json|${here}\n`);
    expect(run(env, ["memory-notes", "--json"], here).stdout).toBe(`npx -y ${SPEC} memory-notes --json|${home}|\n`);
  });

  // As on Windows: Node hands `/d /s /c "<line>"` to `comspec`, here a stand-in that prints it.
  it("on Windows, refuses an argument cmd.exe would read as part of a command", () => {
    const { env } = sandbox();
    const shims = env.PATH!.split(":")[0]!;
    writeFileSync(join(shims, "cmd"), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(join(shims, "cmd"), 0o755);
    const win = ["--import", 'data:text/javascript,Object.defineProperty(process, "platform", { value: "win32" })'];
    const asWindows = (args: string[]) => spawnSync(process.execPath, [...win, RUNNER, ...args], { env: { ...env, comspec: "cmd" }, encoding: "utf8", timeout: 30_000 });
    expect(asWindows(["memory-notes", "C:\\Users\\me\\repo"]).stdout).toBe(`/d\n/s\n/c\n""npx" "-y" "${SPEC}" "memory-notes" "C:\\Users\\me\\repo""\n`);
    for (const arg of ["a%PATH%b", 'x" & calc & "', "a!b"]) {
      const r = asWindows(["memory-notes", arg]);
      expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 1, stdout: "", stderr: `docsworth: an argument (${JSON.stringify(arg)}) has a %, !, " or control character, which cmd.exe would read as part of a command\n` });
    }
  });
});

// The file is a script the plugin's hooks.json runs, so it must be one: read it back.
it("hooks.json runs the hook script that's tested here", () => {
  const hooks = JSON.parse(readFileSync("plugin/hooks/hooks.json", "utf8")) as { hooks: Record<string, { matcher: string; hooks: { type: string; command: string; args: string[]; timeout: number }[] }[]> };
  expect(Object.keys(hooks.hooks)).toEqual(["SessionStart"]);
  expect(hooks.hooks.SessionStart).toEqual([{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/docsworth-session-start.mjs"], timeout: 5 }] }]);
  expect(existsSync(HOOK)).toBe(true);
});
