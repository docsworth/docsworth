import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { type AuditEvent, defaultAuditDir } from "../src/core/audit-log.js";
import { copyAcme, exitOf, until } from "./helpers.js";

// How `docsworth mcp` records its stop, through the real entry point. The MCP SDK's client
// ends stdin, waits 2 s, then sends SIGTERM (and SIGKILL 2 s later); some clients only signal.
// Node runs the CLI itself, with no npx or tsx launcher in between, so a signal reaches the
// server (serve-cli.test.ts says what a launcher cost on CI's Linux).

const MCP = ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "mcp"];

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((c) => c()));

/** The acme example with a required audit log, in a state directory of its own. */
function auditedAcme() {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  const state = mkdtempSync(join(tmpdir(), "docsworth-state-"));
  cleanups.push(() => rmSync(state, { recursive: true, force: true }));
  const cfgFile = join(acme.root, ".knowledge/config.yaml");
  writeFileSync(cfgFile, stringifyYaml({ ...(parseYaml(readFileSync(cfgFile, "utf8")) as Record<string, unknown>), audit_log: { enabled: true, required: true } }));
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DOCSWORTH_NO_GH_CLI: "1", XDG_STATE_HOME: state };
  return { root: acme.root, env, dir: defaultAuditDir(acme.root, env) };
}

function events(dir: string): AuditEvent[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => /^audit-.*\.jsonl$/.test(f)).sort();
  return files.flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as AuditEvent));
}

function spawnMcp(root: string, env: Record<string, string>, node: string[] = []): { child: ChildProcess; stderr: () => string } {
  const child = spawn(process.execPath, [...node, ...MCP, root], { env, stdio: ["pipe", "ignore", "pipe"] });
  cleanups.push(() => void child.kill("SIGKILL"));
  let stderr = "";
  child.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
  return { child, stderr: () => stderr };
}

/**
 * A `git` first on PATH that, while `hold` exists, says so in `held` and waits for `go`: the
 * stop's snapshot spawns git, synchronously, so this is a stop that is slow (git under load).
 * It gives up after 20 s, so a failed test leaves no process behind.
 */
function gatedGit() {
  const bin = mkdtempSync(join(tmpdir(), "docsworth-git-gate-"));
  cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  expect(real).toMatch(/\/git$/);
  writeFileSync(
    join(bin, "git"),
    [
      "#!/bin/sh",
      `if [ -e "${bin}/hold" ]; then`,
      `  : > "${bin}/held"`,
      "  i=0",
      `  while [ ! -e "${bin}/go" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i + 1)); done`,
      "fi",
      `exec "${real}" "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const touch = (name: string) => () => writeFileSync(join(bin, name), "");
  cleanups.push(touch("go"));
  return { bin, hold: touch("hold"), held: () => existsSync(join(bin, "held")), go: touch("go") };
}

describe("docsworth mcp records server_stop however it is stopped (real entry point)", () => {
  it("on a SIGTERM with stdin still open, then exits 0", async () => {
    const { root, env, dir } = auditedAcme();
    const { child, stderr } = spawnMcp(root, env);
    expect(await until(() => stderr().includes("docsworth: serving ")), "it serves").toBe(true);

    child.kill("SIGTERM");
    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
    const log = events(dir);
    expect(log.map((e) => e.kind)).toEqual(["server_start", "server_stop"]);
    // The same stop as on stdin's end: the snapshot served, and server_start's details.
    expect(log[1]!.snapshot).toMatchObject({ content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(log[1]!.detail).toMatchObject({ mode: "local", config_sha256: log[0]!.detail!.config_sha256, policy: expect.any(Object) });
  }, 180_000);

  it("once, when the stop is slow and stdin's end, SIGTERM and SIGINT all ask for it, then exits 0", async () => {
    const git = gatedGit();
    const { root, env, dir } = auditedAcme();
    // A timer keeps the process alive after the stop, as an in-flight response would, so it
    // reads the signals held during the stop for certain, and a second ask that made a second
    // stop would show. Without one, the process could end on its own before reading them.
    const { child, stderr } = spawnMcp(root, { ...env, PATH: `${git.bin}:${env.PATH}` }, ["--import", "data:text/javascript,setInterval(() => {}, 1e9)"]);
    expect(await until(() => stderr().includes("docsworth: serving ")), "it serves").toBe(true);

    // stdin's end starts the stop, which waits in the snapshot's git; both signals arrive
    // during it, as the SDK's SIGTERM does 2 s after the end, and are held till it's done.
    git.hold();
    child.stdin!.end();
    expect(await until(git.held), "the stop is in its git").toBe(true);
    child.kill("SIGTERM");
    child.kill("SIGINT");
    git.go();

    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
    expect(events(dir).map((e) => e.kind)).toEqual(["server_start", "server_stop"]);
  }, 180_000);

  it("on stdin's end without exiting, so in-flight work can finish; a later SIGTERM exits 0", async () => {
    const { root, env, dir } = auditedAcme();
    // The timer stands in for in-flight work, such as a response still to be sent.
    const { child, stderr } = spawnMcp(root, env, ["--import", "data:text/javascript,setInterval(() => {}, 1e9)"]);
    expect(await until(() => stderr().includes("docsworth: serving ")), "it serves").toBe(true);

    child.stdin!.end();
    expect(await until(() => events(dir).some((e) => e.kind === "server_stop")), "server_stop is recorded").toBe(true);
    expect(await exitOf(child, 3000)).toBe("still running");
    child.kill("SIGTERM");
    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
    expect(events(dir).map((e) => e.kind)).toEqual(["server_start", "server_stop"]);
  }, 180_000);

  it("on a SIGTERM while the repo is still loading, once the load ends", async () => {
    const { root, env, dir } = auditedAcme();
    // CODEOWNERS, first read by the load (after server_start), as a FIFO: the load waits in
    // it until this test writes the file's text.
    const codeowners = join(root, "CODEOWNERS");
    const text = readFileSync(codeowners);
    rmSync(codeowners);
    expect(spawnSync("mkfifo", [codeowners]).status).toBe(0);
    const { child } = spawnMcp(root, env);

    expect(await until(() => events(dir).some((e) => e.kind === "server_start")), "server_start is recorded").toBe(true);
    // Opening the FIFO to write succeeds once the load has it open to read (ENXIO till then).
    let fd = -1;
    const reading = await until(() => {
      try {
        fd = openSync(codeowners, constants.O_WRONLY | constants.O_NONBLOCK);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENXIO") return false;
        throw err;
      }
    });
    expect(reading, "the load reads CODEOWNERS").toBe(true);
    child.kill("SIGTERM");
    // The file again, for any later read, then the text this read is waiting for.
    writeFileSync(`${codeowners}.tmp`, text);
    renameSync(`${codeowners}.tmp`, codeowners);
    writeSync(fd, text);
    closeSync(fd);

    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
    expect(events(dir).map((e) => e.kind)).toEqual(["server_start", "server_stop"]);
  }, 180_000);

  it("exits 1, saying so, when a required log can't take server_stop, on a SIGTERM or stdin's end", async () => {
    for (const how of ["SIGTERM", "stdin's end"] as const) {
      const { root, env, dir } = auditedAcme();
      const { child, stderr } = spawnMcp(root, env);
      expect(await until(() => stderr().includes("docsworth: serving ")), "it serves").toBe(true);
      // The day's file becomes a symlink, which the log refuses to write through (root too).
      const [day] = readdirSync(dir).filter((f) => /^audit-.*\.jsonl$/.test(f));
      renameSync(join(dir, day!), join(dir, "moved"));
      symlinkSync(join(dir, "moved"), join(dir, day!));

      if (how === "SIGTERM") child.kill("SIGTERM");
      else child.stdin!.end();
      expect({ how, exit: await exitOf(child) }).toEqual({ how, exit: { code: 1, signal: null } });
      expect(stderr()).toContain("docsworth: couldn't record server_stop: the audit log (file) could not record this call: ");
      expect(readFileSync(join(dir, "moved"), "utf8")).not.toContain("server_stop");
    }
  }, 180_000);
});
