import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRepo } from "../src/core/repo.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../src/core/version.js";
// @ts-expect-error: a plain .mjs module without types
import { findCli, npxDir } from "../plugin/scripts/docsworth-cli.mjs";
import { gitAt } from "./git-fixture.js";
import { ACME, copyAcme, exitOf, makeRepo, NOW, page, until } from "./helpers.js";

// The plugin's scripts find the CLI (docsworth-cli.mjs), and run it in their own process when
// it's known to be Docsworth's: the two hooks, offline, and the MCP launcher, as one
// node instead of two. Stand-in CLI packages record what reached them; nothing reaches the
// registry: PATH holds only a stand-in npx, and HOME is empty.

const HOOK = resolve("plugin/scripts/docsworth-session-start.mjs");
const EDITED = resolve("plugin/scripts/docsworth-file-edited.mjs");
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

// Records how it was loaded, as the main module: with its arguments, directory, repo and pid.
const RECORDER = `
import { writeFileSync } from "node:fs";
if (process.env.STUB_LOADED) writeFileSync(process.env.STUB_LOADED, "loaded");
const show = (...a) => process.stdout.write(JSON.stringify(a) + "\\n");
if (/cli\\.js$/.test(process.argv[1] ?? "")) show("main", process.argv.slice(2), process.cwd(), process.env.DOCSWORTH_KNOWLEDGE_DIR, process.pid);
`;

/** A package at `<root>/<sub>` with a dist/cli.js, named @docsworth/cli at this version unless told. */
function stubCli(root: string, body: string, opts: { name?: string; version?: string; sub?: string } = {}): string {
  const pkg = join(root, opts.sub ?? "pkg");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: opts.name ?? PACKAGE_NAME, version: opts.version ?? PACKAGE_VERSION, type: "module", bin: { docsworth: "dist/cli.js" } }));
  writeFileSync(join(pkg, "dist", "cli.js"), body);
  return join(pkg, "dist", "cli.js");
}

// What the SessionStart hook loads of a CLI: this module, whose pointer here is what it was asked and where it ran.
const ASKED = `
import { writeFileSync } from "node:fs";
if (process.env.STUB_LOADED) writeFileSync(process.env.STUB_LOADED, "loaded");
export const sessionContextAt = (dir, now) => ({ text: JSON.stringify([dir, now instanceof Date, process.cwd()]) });
`;

/** A CLI for the SessionStart hook: `body` is its session-context module, and loading the whole CLI fails, so a hook that does says nothing. */
function stubPointer(root: string, body = ASKED, opts: Parameters<typeof stubCli>[2] = {}): string {
  const cli = stubCli(root, "throw new Error('the whole CLI was loaded');\n", opts);
  mkdirSync(join(cli, "..", "core"));
  writeFileSync(join(cli, "..", "core", "session-context.js"), body);
  return cli;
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

/** How long Claude Code lets the plugin's hook on `event` run, in ms (hooks.json's `timeout`). */
const hookLimit = (event: string) => (JSON.parse(readFileSync("plugin/hooks/hooks.json", "utf8")) as { hooks: Record<string, { hooks: { timeout: number }[] }[]> }).hooks[event]![0]!.hooks[0]!.timeout * 1000;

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

/** The pointer in what the SessionStart hook printed, or its raw output when that isn't one. */
const pointer = (out: string): unknown => {
  try {
    const { hookEventName, additionalContext } = (JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput;
    return hookEventName === "SessionStart" ? JSON.parse(additionalContext) : out;
  } catch {
    return out;
  }
};

describe("the SessionStart hook", () => {
  const hook = (env: Record<string, string>, input: unknown = {}, node: string[] = []) =>
    spawnSync(process.execPath, [...node, HOOK], { env, input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8", timeout: 30_000 });

  it("asks the CLI's session-context module, and nothing else of the CLI, for the project's repo", () => {
    const { env, home } = sandbox();
    const cli = stubPointer(fresh());
    const kb = knowledgeRepo();
    const r = hook({ ...env, DOCSWORTH_BIN: cli }, { cwd: kb, source: "startup" });
    expect({ status: r.status, out: pointer(r.stdout) }).toEqual({ status: 0, out: [kb, true, home] });
    // DOCSWORTH_KNOWLEDGE_DIR wins over the project.
    const other = knowledgeRepo();
    expect(pointer(hook({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: other }, { cwd: kb }).stdout)).toEqual([other, true, home]);
  });

  it("reads the project Claude Code started in, and runs the CLI's code from the home directory", () => {
    const { env, home } = sandbox();
    const cli = stubPointer(fresh());
    const started = knowledgeRepo();
    const later = knowledgeRepo();
    // CLAUDE_PROJECT_DIR is where the session started; a `cd` since moves only the hook's cwd.
    expect(pointer(hook({ ...env, DOCSWORTH_BIN: cli, CLAUDE_PROJECT_DIR: started }, { cwd: later }).stdout)).toEqual([started, true, home]);
    const kb = knowledgeRepo();
    const project = fresh();
    expect(pointer(hook({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: kb, CLAUDE_PROJECT_DIR: project }, { cwd: project }).stdout)).toEqual([kb, true, home]);
    // A relative DOCSWORTH_KNOWLEDGE_DIR is read from the project, as the server reads it.
    const outer = fresh();
    const nested = join(outer, "kb");
    mkdirSync(join(nested, ".knowledge"), { recursive: true });
    writeFileSync(join(nested, ".knowledge", "config.yaml"), "format: 1\n");
    expect(pointer(hook({ ...env, DOCSWORTH_BIN: cli, DOCSWORTH_KNOWLEDGE_DIR: "kb", CLAUDE_PROJECT_DIR: outer }, { cwd: fresh() }).stdout)).toEqual([nested, true, home]);
  });

  it("says nothing, and loads nothing, without a knowledge repo or when turned off", () => {
    const { env } = sandbox();
    const cli = stubPointer(fresh());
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

  it("says nothing with no CLI it can run offline, one it would have to spawn, or one without the module", () => {
    const { env, home } = sandbox();
    const kb = knowledgeRepo();
    const silent = (more: Record<string, string>) => {
      const r = hook({ ...env, ...more }, { cwd: kb });
      return { status: r.status, stdout: r.stdout };
    };
    const none = { status: 0, stdout: "" };
    expect(silent({})).toEqual(none); // no DOCSWORTH_BIN, nothing in npx's cache: no npx either
    expect(silent({ DOCSWORTH_BIN: stubPointer(fresh(), ASKED, { name: "@someone/cli" }) })).toEqual(none);
    // A CLI too old to have the module: it isn't run at all.
    const loaded = join(fresh(), "loaded");
    expect(silent({ DOCSWORTH_BIN: stubCli(fresh(), RECORDER), STUB_LOADED: loaded })).toEqual(none);
    expect(existsSync(loaded)).toBe(false);
    expect(silent({ DOCSWORTH_BIN: stubPointer(fresh(), "export const x = 1;\n") })).toEqual(none);
    expect(silent({ DOCSWORTH_BIN: stubPointer(fresh(), 'export const sessionContextAt = () => { throw new Error("no"); };\n') })).toEqual(none);
    expect(silent({ DOCSWORTH_BIN: stubPointer(fresh(), "throw new Error('broken');\n") })).toEqual(none);
    expect(silent({ DOCSWORTH_BIN: stubPointer(fresh(), 'export const sessionContextAt = () => ({ silent: "no page" });\n') })).toEqual(none);
    // The copy npx installed for this release is used, offline.
    stubPointer(join(home, ".npm", "_npx", HASH, "node_modules"), ASKED, { sub: PACKAGE_NAME });
    expect(pointer(hook(env, { cwd: kb }).stdout)).toEqual([kb, true, home]);
  });

  it("never runs a CLI a project put where a bare or relative DOCSWORTH_BIN would find it", () => {
    const { env } = sandbox();
    const project = knowledgeRepo();
    const planted = stubPointer(project, ASKED, { sub: "look-alike" });
    writeFileSync(planted, RECORDER); // for the launcher, which runs the whole CLI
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
    const { env, home } = sandbox();
    const late = join(fresh(), "late");
    // Answers, then keeps the event loop busy for 3 s with a timer that leaves a mark.
    const lingering = stubPointer(fresh(), ASKED.replace("(dir, now) => (", `(dir, now) => (setTimeout(() => writeFileSync(${JSON.stringify(late)}, "late"), 3000), `));
    const kb = knowledgeRepo();
    const r = hook({ ...env, DOCSWORTH_BIN: lingering }, { cwd: kb });
    expect({ status: r.status, out: pointer(r.stdout), late: existsSync(late) }).toEqual({ status: 0, out: [kb, true, home], late: false });
  });

  // On a machine under load, reading a CLI's files off the disk takes seconds. Claude Code stops the hook at hooks.json's
  // limit and the hook ends itself at its own: either one, too short, and the session starts with no pointer.
  it("still says it when the CLI takes 6 seconds to load", () => {
    const { env } = sandbox();
    const said = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "the pointer" } });
    const slow = "await new Promise((r) => setTimeout(r, 6000));\n";
    // Slow whichever of the CLI's files the hook loads.
    const cli = stubCli(fresh(), `${slow}export const program = { commands: [{ name: () => "session-context", exitOverride() {} }], exitOverride() {}, async parseAsync() { process.stdout.write(${JSON.stringify(`${said}\n`)}); } };\n`);
    mkdirSync(join(cli, "..", "core"));
    writeFileSync(join(cli, "..", "core", "session-context.js"), `${slow}export const sessionContextAt = () => ({ text: "the pointer" });\n`);
    const r = spawnSync(process.execPath, [HOOK], { env: { ...env, DOCSWORTH_BIN: cli }, input: JSON.stringify({ cwd: knowledgeRepo() }), encoding: "utf8", timeout: hookLimit("SessionStart") });
    expect({ status: r.status, stdout: r.stdout }).toEqual({ status: 0, stdout: `${said}\n` });
  }, 60_000);

  it("ends itself on a CLI that hangs, before Claude Code would stop it", () => {
    const { env } = sandbox();
    // The hook's own limit is said on stderr, and up once the CLI has hung, however fast this machine is.
    const held = ["--import", "data:text/javascript,globalThis.setTimeout = (f, ms) => { process.stderr.write(String(ms)); globalThis.limitUp = f; return { unref() {} }; };"];
    const hang = stubPointer(fresh(), 'setInterval(() => {}, 1000); process.stderr.write(" hung"); setImmediate(globalThis.limitUp); await new Promise(() => {});\n');
    const r = hook({ ...env, DOCSWORTH_BIN: hang }, { cwd: knowledgeRepo() }, held);
    expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 0, stdout: "", stderr: expect.stringMatching(/^\d+ hung$/) });
    expect(parseInt(r.stderr)).toBeLessThan(hookLimit("SessionStart"));
  });

  it("with the real CLI: the pointer for the example, and no team-only page's title", () => {
    const { env } = sandbox();
    const cli = stubPointer(fresh(), `export { sessionContextAt } from ${JSON.stringify(resolve("src/core/session-context.ts"))};\n`);
    const r = spawnSync(process.execPath, ["--import", "tsx", HOOK], { env: { ...env, DOCSWORTH_BIN: cli }, input: JSON.stringify({ cwd: resolve(ACME) }), encoding: "utf8", cwd: process.cwd(), timeout: 60_000 });
    expect(r.stderr).toBe("");
    // Word for word what the command says, which people read to see it.
    expect(r.stdout).toBe(spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "session-context", "--hook", resolve(ACME)], { env, encoding: "utf8", timeout: 60_000 }).stdout);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    const text = out.hookSpecificOutput.additionalContext;
    expect(text).toMatch(/^A team knowledge base is connected through the Docsworth plugin .*: \d+ canonical pages \(/);
    const restricted = loadRepo(resolve(ACME)).pages.filter((p) => p.acl !== "internal");
    expect(restricted.length).toBeGreaterThan(0);
    for (const p of restricted) expect(text).not.toContain(p.title);
  }, 60_000);
});

describe("the hook on Claude's edits", () => {
  // A stand-in for the CLI's own module: records that it was asked, where and what, and answers with a sentence.
  const ASKED = `
import { appendFileSync } from "node:fs";
export const agentSentence = async (dir, file) => {
  appendFileSync(process.env.STUB_ASKED, JSON.stringify([dir, file, process.cwd()]) + "\\n");
  return file.endsWith("plain.sh") ? null : "A page describes " + file;
};
`;
  /** A sandbox with that CLI, a temporary folder of its own, and what was asked of it so far. */
  function edits(module = ASKED) {
    const { home, env } = sandbox();
    const pkg = fresh();
    const cli = stubCli(pkg, "throw new Error('all of the CLI, which the hook has no need of');\n");
    mkdirSync(join(pkg, "pkg/dist/core"));
    writeFileSync(join(pkg, "pkg/dist/core/describes.js"), module);
    const [tmp, asked] = [fresh(), join(fresh(), "asked")];
    const base: Record<string, string> = { ...env, DOCSWORTH_BIN: cli, TMPDIR: tmp, STUB_ASKED: asked };
    const run = (input: unknown, more: Record<string, string> = {}) => {
      const r = spawnSync(process.execPath, [EDITED], { env: { ...base, ...more }, input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8", timeout: 60_000 });
      expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
      return r.stdout && (JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } });
    };
    return { home, base, tmp, run, asked: () => (existsSync(asked) ? lines(readFileSync(asked, "utf8")) : []) };
  }
  // As Claude Code sends it, but for `tool_response`.
  const edit = (cwd: string, file: string, { tool = "Edit", session = "s1" } = {}) => ({
    session_id: session,
    transcript_path: "/t.jsonl",
    cwd,
    permission_mode: "default",
    hook_event_name: "PostToolUse",
    tool_name: tool,
    tool_input: tool === "NotebookEdit" ? { notebook_path: file, new_source: "1" } : { file_path: file, old_string: "a", new_string: "b" },
    tool_use_id: "toolu_1",
  });

  /** What the hook says, started without waiting for it. */
  const started = (env: Record<string, string>, input: unknown) =>
    new Promise<string>((done) => {
      const child = spawn(process.execPath, [EDITED], { env, stdio: ["pipe", "pipe", "inherit"] });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.on("close", () => done(text));
      child.stdin.end(JSON.stringify(input));
    });

  it("says what the CLI says of the file, for each tool that changes one, from the home directory", () => {
    const kb = knowledgeRepo();
    const { run, asked, home } = edits();
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"])
      expect(run(edit(kb, `/code/${tool}.sh`, { tool })), tool).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `A page describes /code/${tool}.sh` } });
    expect(asked()).toEqual(["Edit", "Write", "MultiEdit", "NotebookEdit"].map((tool) => [kb, `/code/${tool}.sh`, home]));
    // The project as the session started it, and DOCSWORTH_KNOWLEDGE_DIR over it.
    const other = knowledgeRepo();
    run(edit(fresh(), "/code/a.sh", { session: "s2" }), { CLAUDE_PROJECT_DIR: other });
    run(edit(kb, "/code/b.sh", { session: "s2" }), { DOCSWORTH_KNOWLEDGE_DIR: other });
    expect(asked().slice(-2)).toEqual([[other, "/code/a.sh", home], [other, "/code/b.sh", home]]);
  });

  it("asks of a file once in a session, and speaks of five at most", () => {
    const kb = knowledgeRepo();
    const { run, asked } = edits();
    const spoke = (file: string, session = "s1") => run(edit(kb, `/code/${file}`, { session })) !== "";
    expect([spoke("a.sh"), spoke("a.sh"), spoke("plain.sh"), spoke("plain.sh")]).toEqual([true, false, false, false]);
    expect(asked()).toHaveLength(2);
    expect(["b.sh", "c.sh", "d.sh", "e.sh", "f.sh", "g.sh"].map((f) => spoke(f))).toEqual([true, true, true, true, false, false]);
    // Once five are told, nothing more is asked.
    expect(asked()).toHaveLength(6);
    expect(spoke("a.sh", "../s2")).toBe(true);
  });

  it("speaks of five at most where edits are made at once", async () => {
    const kb = knowledgeRepo();
    const { base } = edits();
    const out = await Promise.all(Array.from({ length: 8 }, (_, i) => started(base, edit(kb, `/code/${i}.sh`))));
    expect(out.filter(Boolean)).toHaveLength(5);
  }, 60_000);

  it("says nothing where it can't remember what it has said: in a folder that's another's to write to, or that can't be made", () => {
    const kb = knowledgeRepo();
    const { run, asked, tmp } = edits();
    const ours = join(tmp, `docsworth-edits-${process.getuid!()}`);
    mkdirSync(ours);
    chmodSync(ours, 0o777);
    expect(run(edit(kb, "/code/a.sh"))).toBe("");
    rmSync(ours, { recursive: true });
    symlinkSync(fresh(), ours);
    expect(run(edit(kb, "/code/a.sh"))).toBe("");
    rmSync(ours);
    writeFileSync(ours, "");
    expect(run(edit(kb, "/code/a.sh"))).toBe("");
    expect(asked()).toEqual([]);
    rmSync(ours);
    expect(run(edit(kb, "/code/a.sh"))).not.toBe("");
  });

  it("says nothing, and asks nothing, when turned off, without a knowledge repo, or of what isn't an edit of a file", () => {
    const kb = knowledgeRepo();
    const { run, asked, tmp } = edits();
    const file = "/code/a.sh";
    expect(run(edit(kb, file), { DOCSWORTH_SESSION_CONTEXT: "off" })).toBe("");
    expect(run(edit(fresh(), file))).toBe("");
    for (const input of ["", "nonsense", "null", {}, { ...edit(kb, file), tool_input: null }, { ...edit(kb, file), session_id: 7 }, edit(kb, "code/a.sh")]) expect(run(input), JSON.stringify(input)).toBe("");
    expect(asked()).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("says nothing with no CLI it can run offline, one without this, or one that fails", () => {
    const kb = knowledgeRepo();
    const { base, run } = edits();
    const { DOCSWORTH_BIN: _, ...bare } = base;
    const none = spawnSync(process.execPath, [EDITED], { env: bare, input: JSON.stringify(edit(kb, "/code/a.sh")), encoding: "utf8", timeout: 60_000 });
    expect([none.status, none.stdout]).toEqual([0, ""]);
    expect(run(edit(kb, "/code/a.sh"), { DOCSWORTH_BIN: stubCli(fresh(), RECORDER) })).toBe("");
    expect(edits("export const other = 1;\n").run(edit(kb, "/code/a.sh"))).toBe("");
    expect(edits("export const agentSentence = async () => { throw new Error('no'); };\n").run(edit(kb, "/code/a.sh"))).toBe("");
  });

  // As for the SessionStart hook: on a machine under load, reading the CLI's files off the disk takes seconds.
  it("still says it when the CLI takes 5 seconds to load", () => {
    const { base } = edits(`await new Promise((r) => setTimeout(r, 5000));\n${ASKED}`);
    const r = spawnSync(process.execPath, [EDITED], { env: base, input: JSON.stringify(edit(knowledgeRepo(), "/code/a.sh")), encoding: "utf8", timeout: hookLimit("PostToolUse") });
    expect({ status: r.status, stdout: r.stdout }).toEqual({ status: 0, stdout: expect.stringContaining("A page describes /code/a.sh") });
  }, 60_000);

  // The hook's own limit, up at once where the CLI says it hangs (`limitUp`), so that no test waits for it; and the time, STUB_LATER ms from now.
  const HELD = ["--import", `data:text/javascript,${encodeURIComponent("const now = Date.now; Date.now = () => now() + Number(process.env.STUB_LATER ?? 0); const later = globalThis.setTimeout; globalThis.setTimeout = (f, ms) => { globalThis.limitUp = () => { process.stderr.write(String(ms)); f(); }; globalThis.setTimeout = later; return { unref() {} }; };")}`];
  const HANG = "{ setInterval(() => {}, 1000); if (globalThis.limitUp) setImmediate(globalThis.limitUp); await new Promise(() => {}); }";
  /** The stand-in CLI, which hangs as it loads or once it's asked, or fails, as STUB_HANGS says. */
  const HANGS = `import { appendFileSync as note } from "node:fs";
if (process.env.STUB_HANGS === "loading") { note(process.env.STUB_ASKED, '["loading"]\\n'); ${HANG} }
${ASKED.replace("  return file", `  if (process.env.STUB_HANGS === "asked") ${HANG}\n  if (process.env.STUB_HANGS === "fails") throw new Error("no");\n  return file`)}`;
  /** One edit with HELD: what the hook said, and whether its limit ended it. */
  const held = (base: Record<string, string>, input: unknown, more: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [...HELD, EDITED], { env: { ...base, ...more }, input: JSON.stringify(input), encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(0);
    return { said: r.stdout !== "", limit: r.stderr && Number(r.stderr) };
  };

  it("ends itself on a CLI that hangs, before Claude Code would stop it", () => {
    const { base } = edits(HANGS);
    const { said, limit } = held(base, edit(knowledgeRepo(), "/code/a.sh"), { STUB_HANGS: "asked" });
    expect(said).toBe(false);
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThan(hookLimit("PostToolUse"));
  });

  it.each(["loading", "asked"])("says at the next edit what a run cut off didn't (%s), and then no more", (when) => {
    const kb = knowledgeRepo();
    const { base, asked } = edits(HANGS);
    const a = edit(kb, "/code/a.sh");
    expect(held(base, a, { STUB_HANGS: when })).toEqual({ said: false, limit: expect.any(Number) });
    expect(asked()).toHaveLength(1);
    expect([held(base, a).said, held(base, a).said]).toEqual([true, false]);
    // Nothing to tell is an answer too.
    const plain = edit(kb, "/code/plain.sh");
    held(base, plain, { STUB_HANGS: when });
    expect([held(base, plain).said, held(base, plain).said]).toEqual([false, false]);
    expect(asked()).toHaveLength(4);
  }, 60_000);

  it("says at the next edit what a run that Claude Code stopped didn't", async () => {
    const kb = knowledgeRepo();
    const { base, run, asked } = edits(HANGS);
    const child = spawn(process.execPath, [EDITED], { env: { ...base, STUB_HANGS: "loading" }, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(JSON.stringify(edit(kb, "/code/a.sh")));
    expect(await until(() => asked().length === 1)).toBe(true);
    child.kill("SIGKILL");
    expect(await exitOf(child)).toEqual({ code: null, signal: "SIGKILL" });
    expect(run(edit(kb, "/code/a.sh"))).not.toBe("");
  }, 60_000);

  it("asks no more for an hour once three runs in it gave no answer, whichever files they were for", () => {
    const kb = knowledgeRepo();
    const { base, asked } = edits(HANGS);
    const minutes = (n: number) => ({ STUB_LATER: String(n * 60_000) });
    // The same file or another: an edit waits as long for either.
    for (const [i, [file, how]] of [["a.sh", "loading"], ["a.sh", "asked"], ["b.sh", "fails"]].entries()) held(base, edit(kb, `/code/${file}`), { ...minutes(i), STUB_HANGS: how! });
    expect(asked()).toHaveLength(3);
    for (const file of ["a.sh", "c.sh"]) expect(held(base, edit(kb, `/code/${file}`), minutes(3)).said, file).toBe(false);
    expect(asked()).toHaveLength(3);
    // Another session has its own three.
    expect(held(base, edit(kb, "/code/a.sh", { session: "s2" }), minutes(3)).said).toBe(true);
    // The first is over an hour old.
    expect(held(base, edit(kb, "/code/a.sh"), minutes(61)).said).toBe(true);
  }, 60_000);

  it("asks on after any number of runs that gave an answer", () => {
    const kb = knowledgeRepo();
    const { base } = edits(HANGS);
    for (const i of [0, 1, 2, 3]) expect(held(base, edit(kb, `/code/${i}plain.sh`), { STUB_LATER: String(i * 60_000) }).said, String(i)).toBe(false);
    for (const i of [4, 5, 6, 7]) expect(held(base, edit(kb, `/code/${i}.sh`), { STUB_LATER: String(i * 60_000) }).said, String(i)).toBe(true);
  }, 60_000);

  // Each waits, once asked, until STUB_AT_ONCE have been, so that none has left its mark when another looks for it. With STUB_FOLDER, a page
  // names that folder; with STUB_BOTH, another names the file.
  const TOGETHER = `
import { appendFileSync, readFileSync } from "node:fs";
const { STUB_ASKED, STUB_AT_ONCE, STUB_FOLDER, STUB_BOTH } = process.env;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export const agentSentence = async (dir, file, now, env, most, once) => {
  appendFileSync(STUB_ASKED, JSON.stringify([dir, file, process.cwd()]) + "\\n");
  while (readFileSync(STUB_ASKED, "utf8").trim().split("\\n").length < STUB_AT_ONCE) await pause(20);
  if (!STUB_FOLDER) return "1 page";
  if (!once(STUB_FOLDER)) return STUB_BOTH ? "1 page" : null;
  // The other, which hears that the folder is told, is done before this one speaks.
  await pause(1000);
  return STUB_BOTH ? "2 pages" : "1 page";
};
`;
  it.each([
    ["of one file", ["a.sh", "a.sh"], {}, "1 page"],
    ["of one file, told by its folder", ["a.sh", "a.sh"], { STUB_FOLDER: "/code" }, "1 page"],
    ["of one file, told by its folder and by itself", ["a.sh", "a.sh"], { STUB_FOLDER: "/code", STUB_BOTH: "1" }, "2 pages"],
    ["of two files, told by their folder", ["a.sh", "b.sh"], { STUB_FOLDER: "/code" }, "1 page"],
  ])("speaks once of two edits at once %s", async (_, files, more, said) => {
    const kb = knowledgeRepo();
    const { base, asked } = edits(TOGETHER);
    const out = await Promise.all(files.map((f) => started({ ...base, STUB_AT_ONCE: "2", ...more }, edit(kb, `/code/${f}`))));
    expect(asked()).toHaveLength(2);
    expect(out.filter(Boolean).map((o) => JSON.parse(o).hookSpecificOutput.additionalContext)).toEqual([said]);
  }, 60_000);

  it("doesn't take runs that are still going for ones that gave no answer", async () => {
    const kb = knowledgeRepo();
    const { base } = edits(TOGETHER);
    const out = await Promise.all(["a.sh", "b.sh", "c.sh", "d.sh"].map((f) => started({ ...base, STUB_AT_ONCE: "4" }, edit(kb, `/code/${f}`))));
    expect(out.filter(Boolean)).toHaveLength(4);
  }, 60_000);

  it("with the real CLI: how many pages describe the file, and no page's title; and of a folder a page names, once for all its files", () => {
    const { root, cleanup } = makeRepo(
      {
        "knowledge/a.md": page({ id: "rb-deploy", title: "Deploy the shop" }, "`scripts/deploy.sh`\n"),
        "knowledge/b.md": page({ id: "svc-worker", title: "The worker", sources: [{ repo: "acme/shop", path: "services/worker", commit: "a".repeat(40) }] }, "# W\n"),
      },
      { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/shop\n" },
    );
    dirs.push(root);
    const git = gitAt(root);
    git.write({ "scripts/deploy.sh": "echo\n" });
    const { base } = edits();
    const pkg = fresh();
    const cli = stubCli(pkg, "");
    mkdirSync(join(pkg, "pkg/dist/core"));
    writeFileSync(join(pkg, "pkg/dist/core/describes.js"), `import { agentSentence as say } from ${JSON.stringify(resolve("src/core/describes.ts"))};\nexport const agentSentence = (dir, file, _now, ...rest) => say(dir, file, new Date(${NOW.getTime()}), ...rest);\n`);
    // tsx's own folder is in the temporary one: it must be one it can write to.
    const run = (file: string, session?: string) => {
      const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), EDITED], { env: { ...base, DOCSWORTH_BIN: cli, GITHUB_TOKEN: "gho_madeup" }, input: JSON.stringify(edit(root, join(root, file), { session })), encoding: "utf8", timeout: 60_000 });
      expect(r.stderr).toBe("");
      return r;
    };
    const r = run("scripts/deploy.sh");
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toMatch(/^1 page in your team's knowledge base describes `scripts\/deploy\.sh`\. /);
    expect(r.stdout).not.toMatch(/rb-deploy|Deploy the shop/);
    const worker = ["main.ts", "lib/retry.ts"].map((f) => `services/worker/${f}`);
    expect(run(worker[0]!).stdout).toContain("1 page in your team's knowledge base describes the folder of `services/worker/main.ts`. ");
    expect(run(worker[1]!).stdout).toBe("");
    expect(run(worker[1]!, "s2").stdout).toContain("the folder of `services/worker/lib/retry.ts`");
    cleanup();
  }, 120_000);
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

// Each file is a script the plugin's hooks.json runs, so it must be one: read them back.
it("hooks.json runs the hook scripts that are tested here", () => {
  const hooks = JSON.parse(readFileSync("plugin/hooks/hooks.json", "utf8")) as { hooks: Record<string, { matcher: string; hooks: { type: string; command: string; args: string[]; timeout: number }[] }[]> };
  expect(Object.keys(hooks.hooks)).toEqual(["SessionStart", "PostToolUse"]);
  expect(hooks.hooks.SessionStart).toEqual([{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/docsworth-session-start.mjs"], timeout: 15 }] }]);
  expect(hooks.hooks.PostToolUse).toEqual([{ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/docsworth-file-edited.mjs"], timeout: 15 }] }]);
  expect([HOOK, EDITED].map((f) => existsSync(f))).toEqual([true, true]);
});
