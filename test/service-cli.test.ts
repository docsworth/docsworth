import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { serviceStateDir } from "../src/core/service/paths.js";
import { addRepo, setPort } from "../src/core/service/registry.js";
import { TOKEN_FILE } from "../src/core/serve/token.js";
import { SOCKET_ON_STDIN } from "../src/core/service/unit.js";
import { acmeOnGitHub, copyAcme, exitOf, stoppedAt } from "./helpers.js";

// The real `docsworth service run` and `docsworth open` (R6, R7, R12–R14): the registry and
// token in temporary XDG directories, two copies of the example repo, and node running the CLI
// itself, as the serve CLI test does, so signals reach it.

// By absolute paths: `open` runs from other directories, where `tsx` alone wouldn't resolve.
const CLI = ["--import", import.meta.resolve("tsx"), join(process.cwd(), "src/cli.ts"), "--as-of", "2026-11-02"];

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function env(extra: Record<string, string> = {}): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-svc-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    DOCSWORTH_NO_GH_CLI: "1",
    DOCSWORTH_SERVICE_NAME: `docsworth-test-${process.pid}`,
    BROWSER: "none",
    ...extra,
  };
}

function repos(e: Record<string, string>, ...roots: { root: string; name: string }[]) {
  for (const r of roots) addRepo(r.root, { env: e, name: r.name });
}

function acme(): string {
  const a = copyAcme();
  cleanups.push(a.cleanup);
  return a.root;
}

/** Runs `service run --port 0` and resolves with the port once it says it's serving. */
function run(e: Record<string, string>): Promise<{ child: ChildProcess; port: number; said: () => string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...CLI, "service", "run", "--port", "0"], { env: e, stdio: ["ignore", "ignore", "pipe"] });
    cleanups.push(() => void child.kill("SIGKILL"));
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => {
      stderr += d;
      const m = /docsworth: serving \d+ repos? at http:\/\/127\.0\.0\.1:(\d+)\/\n/.exec(stderr);
      if (m) done({ child, port: Number(m[1]), said: () => stderr });
    });
    child.on("exit", (code) => fail(new Error(`exited ${code}: ${stderr}`)));
  });
}

/** Runs a one-shot CLI command. */
function cli(e: Record<string, string>, args: string[], cwd = process.cwd()): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [...CLI, ...args], { env: e, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d: Buffer) => (stdout += d));
    child.stderr!.on("data", (d: Buffer) => (stderr += d));
    child.on("exit", (code) => done({ code, stdout, stderr }));
  });
}

function get(port: number, path: string, headers: Record<string, string> = {}, method = "GET", body?: string) {
  return new Promise<{ status: number; body: string }>((done, fail) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d));
      res.on("end", () => done({ status: res.statusCode!, body: text }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

const tokenOf = (e: Record<string, string>) => readFileSync(join(serviceStateDir(e), TOKEN_FILE), "utf8").trim();

describe("docsworth service run (CLI)", () => {
  it("serves every registered repo on one port, each at /r/<name>/mcp, and stops cleanly", async () => {
    const e = env();
    // In local mode each repo is the local person's, named by their own local.yaml.
    mkdirSync(join(e.XDG_CONFIG_HOME!, "docsworth"), { recursive: true });
    writeFileSync(join(e.XDG_CONFIG_HOME!, "docsworth", "local.yaml"), "name: Sam\n");
    repos(e, { root: acme(), name: "one" }, { root: acme(), name: "two" });
    const { child, port } = await run(e);
    const token = tokenOf(e);
    const bearer = { authorization: `Bearer ${token}` };

    const listed = await get(port, "/repos", bearer);
    expect(JSON.parse(listed.body)).toEqual({ repos: [{ name: "one", state: "ready", mode: "local", login: "Sam" }, { name: "two", state: "ready", mode: "local", login: "Sam" }] });

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/r/two/mcp`), { requestInit: { headers: bearer } });
    const client = new Client({ name: "cli-test", version: "1" });
    await client.connect(transport);
    const read = await client.callTool({ name: "read", arguments: { id: "rb-deploy-prod" } });
    expect((read.structuredContent as { id: string }).id).toBe("rb-deploy-prod");
    await client.close();

    const choose = await get(port, "/mcp", { ...bearer, "content-type": "application/json", accept: "application/json, text/event-stream" }, "POST", "{}");
    expect(JSON.parse(choose.body).error.code).toBe("choose_repo");

    child.kill("SIGTERM");
    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
  });

  it("stops cleanly from the moment it says it's serving", async () => {
    const e = env();
    repos(e, { root: acme(), name: "one" });
    const child = spawn(process.execPath, [...stoppedAt("docsworth: serving "), ...CLI, "service", "run", "--port", "0"], { env: e, stdio: "ignore" });
    cleanups.push(() => void child.kill("SIGKILL"));
    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
  });

  it("says when no repo is registered", async () => {
    const r = await cli(env(), ["service", "run", "--port", "0"]);
    expect([r.code, r.stderr.trim()]).toEqual([2, "docsworth: no repos are registered: `docsworth service add <dir>`"]);
  });

  it("builds identity without a token or pin from its environment: neither is used", async () => {
    // gh is off, so the only token there could be is the inherited one, which the service
    // must not use: the repo is then unavailable because there's no token at all.
    const e = env({ GITHUB_TOKEN: "ghp_inherited", GH_TOKEN: "gho_inherited", DOCSWORTH_GITHUB_USER: "someone", DOCSWORTH_GITHUB_API_URL: "http://127.0.0.1:9/" });
    const gh = acmeOnGitHub();
    cleanups.push(gh.cleanup);
    repos(e, { root: gh.root, name: "gh" });
    const { port } = await run(e);
    const listed = await get(port, "/repos", { authorization: `Bearer ${tokenOf(e)}` });
    expect(JSON.parse(listed.body)).toEqual({
      repos: [{ name: "gh", state: "unavailable", reason: "github.repo is acme/knowledge, so a GitHub token is required (set GITHUB_TOKEN or run `gh auth login`)" }],
    });
  });
});

describe("the port, handed over as launchd does (desktop app, R9)", () => {
  /** A listening socket, and its file descriptor to give a child. This process then lets go of it. */
  async function listening(host: string): Promise<{ fd: number; port: number; letGo: () => Promise<void> }> {
    const s = createTcpServer();
    await new Promise<void>((r) => s.listen(0, host, () => r()));
    const letGo = () => new Promise<void>((r) => s.close(() => r()));
    return { fd: (s as unknown as { _handle: { fd: number } })._handle.fd, port: (s.address() as AddressInfo).port, letGo };
  }

  /** `service run` on the registry's port with `stdin` as its fd 0, as launchd starts it. */
  function started(e: Record<string, string>, stdin: number | "ignore"): Promise<{ child: ChildProcess; port: number; said: () => string }> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [...CLI, "service", "run"], { env: e, stdio: [stdin, "ignore", "pipe"] });
      cleanups.push(() => void child.kill("SIGKILL"));
      let stderr = "";
      child.stderr!.on("data", (d: Buffer) => {
        stderr += d;
        const m = /docsworth: serving \d+ repos? at http:\/\/127\.0\.0\.1:(\d+)\/\n/.exec(stderr);
        if (m) done({ child, port: Number(m[1]), said: () => stderr });
      });
      child.on("exit", (code) => fail(new Error(`exited ${code}: ${stderr}`)));
    });
  }

  const listed = async (e: Record<string, string>, port: number) => JSON.parse((await get(port, "/repos", { authorization: `Bearer ${tokenOf(e)}` })).body) as Record<string, unknown>;

  it("serves on the socket it's handed, says so to whoever holds the token, and stops cleanly", async () => {
    const e = env({ [SOCKET_ON_STDIN]: "1" });
    repos(e, { root: acme(), name: "one" });
    const socket = await listening("127.0.0.1");
    setPort(socket.port, e);
    const starting = started(e, socket.fd);
    await socket.letGo();
    // Bound already, by the socket it was handed: listening for itself would fail.
    const { child, port, said } = await starting;
    expect(port).toBe(socket.port);
    expect(await listed(e, port)).toMatchObject({ repos: [{ name: "one", state: "ready" }], port_held: true });
    expect((await get(port, "/mode")).body).toBe('{"mode":"local"}'); // and to nobody else
    expect(said()).not.toContain("macOS");
    child.kill("SIGTERM");
    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
  });

  // Another port, every address, and nothing that is a socket at all.
  it.for(["another port", "every address", "no socket"] as const)("never listens on a socket that isn't its own address and port (%s): it listens for itself", async (how) => {
    const e = env({ [SOCKET_ON_STDIN]: "1" });
    repos(e, { root: acme(), name: "one" });
    const free = await listening("127.0.0.1");
    await free.letGo();
    const socket = how === "no socket" ? null : await listening(how === "another port" ? "127.0.0.1" : "0.0.0.0");
    const want = how === "every address" ? socket!.port : free.port;
    setPort(want, e);
    const starting = started(e, socket?.fd ?? "ignore").catch((err: Error) => err);
    await socket?.letGo();
    const up = await starting;
    if (up instanceof Error) {
      // Linux doesn't let it listen beside the every-address socket: it exits, to be started again.
      expect([how, up.message]).toEqual(["every address", expect.stringContaining(`port ${want} is in use`)]);
      return;
    }
    expect(up.port).toBe(want);
    expect(await listed(e, up.port)).toMatchObject({ port_held: false });
    expect(up.said()).toContain(`macOS didn't hand over port ${want}, so the service listens on it itself: \`docsworth service status\` says what gives it back`);
  });

  it("ignores its standard input when the unit doesn't say it's a socket, and says nothing of the port", async () => {
    const e = env();
    repos(e, { root: acme(), name: "one" });
    const { port, said } = await run(e);
    expect(await listed(e, port)).not.toHaveProperty("port_held");
    expect(said()).not.toContain("macOS");
  });
});

describe("each repo's own GitHub account pin, in one process (R10, R15; #158's pin)", () => {
  it("asks gh for the account the repo is pinned to, never an inherited DOCSWORTH_GITHUB_USER's", async () => {
    // A fake gh, first on PATH, that records what it was asked and gives each account its token.
    const bin = mkdtempSync(join(tmpdir(), "docsworth-fake-gh-"));
    cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
    const asked = join(bin, "asked.log");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${asked}"\nif [ "$1 $2 $3" = "auth token --user" ]; then echo "gho_token_of_$4"; exit 0; fi\necho gho_token_of_active\n`, { mode: 0o755 });
    // A fake GitHub that says whose each token is.
    const gh = createServer((req, res) => {
      const login = /gho_token_of_(\w+)/.exec(req.headers.authorization ?? "")?.[1];
      const send = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.url === "/user") return send({ login });
      if (req.url === "/repos/acme/knowledge") return send({ full_name: "acme/knowledge", owner: { login: "acme", id: 1 }, permissions: { push: false } });
      if (req.url?.startsWith("/user/teams")) return send([]);
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => gh.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => gh.close(() => r())));
    const api = `http://127.0.0.1:${(gh.address() as AddressInfo).port}`;

    const pinned = acmeOnGitHub();
    cleanups.push(pinned.cleanup);
    spawnSync("git", ["init", "-q", pinned.root]);
    spawnSync("git", ["-C", pinned.root, "config", "docsworth.githubUser", "alice"]);
    const e = env({ PATH: `${bin}:${process.env.PATH ?? ""}`, DOCSWORTH_GITHUB_USER: "bob", DOCSWORTH_GITHUB_API_URL: api });
    delete (e as Record<string, string>).DOCSWORTH_NO_GH_CLI;
    mkdirSync(e.HOME!, { recursive: true });
    repos(e, { root: pinned.root, name: "pinned" });
    const { port } = await run(e);
    const listed = await get(port, "/repos", { authorization: `Bearer ${tokenOf(e)}` });
    expect(JSON.parse(listed.body)).toEqual({ repos: [{ name: "pinned", state: "ready", mode: "github", login: "alice" }] });
    const lines = readFileSync(asked, "utf8").trim().split("\n");
    expect(lines).toContain("auth token --user alice");
    expect(lines.filter((l) => l.includes("bob"))).toEqual([]);
  });
});

describe("docsworth open (CLI)", () => {
  it("prints a link with a single-use code for the repo named, which /connect trades for the token", async () => {
    const e = env();
    const one = acme();
    repos(e, { root: one, name: "one" }, { root: acme(), name: "two" });
    const { port } = await run(e);
    setPort(port, e);

    const named = await cli(e, ["open", "two"]);
    expect(named.code).toBe(0);
    const link = new RegExp(`^docsworth: open this link within a minute; it works once: http://127\\.0\\.0\\.1:${port}/r/two/#c=([A-Za-z0-9_-]{22})$`).exec(named.stdout.trim());
    expect(link).not.toBeNull();
    const own = { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" };
    expect(JSON.parse((await get(port, "/connect", own, "POST", JSON.stringify({ code: link![1] }))).body)).toEqual({ token: tokenOf(e) });

    // Inside a registered repo, that one; elsewhere, the list of repos.
    expect((await cli(e, ["open"], join(one, "knowledge"))).stdout).toMatch(new RegExp(`:${port}/r/one/#c=`));
    expect((await cli(e, ["open"], tmpdir())).stdout).toMatch(new RegExp(`:${port}/#c=`));
    const unknown = await cli(e, ["open", "three"]);
    expect([unknown.code, unknown.stderr.trim()]).toEqual([2, "docsworth: no registered repo is named or at three: see `docsworth service status`"]);
  });

  it("says when the service isn't running", async () => {
    const e = env();
    repos(e, { root: acme(), name: "one" });
    setPort(9, e);
    const r = await cli(e, ["open"]);
    expect([r.code, r.stderr.trim()]).toEqual([2, "docsworth: the Docsworth service isn't running on port 9: see `docsworth service status`"]);
  });
});

describe("what the Mac app asks (CLI)", () => {
  /** Each answers in one line of JSON on stdout, with nothing else beside it there. */
  const answer = async (e: Record<string, string>, ...args: string[]) => {
    const r = await cli(e, ["service", ...args]);
    expect(r.stdout.trim().split("\n"), r.stderr).toHaveLength(1);
    return { code: r.code, answer: JSON.parse(r.stdout) as Record<string, unknown> & { error?: { code: string } }, all: r.stdout + r.stderr };
  };

  it("status, prove and check answer in JSON, by their exit codes, and never with the token", async () => {
    const e = env();
    const one = acme();
    repos(e, { root: one, name: "one" });
    const { port } = await run(e);
    setPort(port, e);
    const [status, proved, coded, checked, nowhere] = await Promise.all([
      answer(e, "status", "--json"),
      answer(e, "prove", "--json"),
      answer(e, "prove", "--json", "--code"),
      answer(e, "check", one, "--json"),
      answer(e, "check", join(one, "nowhere"), "--json"),
    ]);
    // Run by hand, not installed: it proves itself, but it isn't the login service, and gets no code.
    expect([status.code, status.answer]).toEqual([1, expect.objectContaining({ installed: false, port, proven: "ok", repos: [expect.objectContaining({ name: "one", path: one, state: "ready" })] })]);
    for (const r of [proved, coded]) expect([r.code, r.answer]).toEqual([1, { error: { code: "not_a_service", message: `a Docsworth server started by hand has port ${port}, not the login service` } }]);
    expect([checked.code, checked.answer]).toEqual([0, { path: one, registered: "one", protected: false, config: "ok", github: null }]);
    expect([nowhere.code, nowhere.answer.error?.code]).toEqual([1, "not_a_folder"]);
    const token = tokenOf(e);
    for (const r of [status, proved, coded, checked]) expect(r.all).not.toContain(token);
  });

  it("prove says when nothing answers, and start when there's no service to start; the JSON forms want --json", async () => {
    const e = env();
    setPort(9, e);
    const [proved, started, plain] = await Promise.all([answer(e, "prove", "--json"), cli(e, ["service", "start"]), cli(e, ["service", "prove"])]);
    expect([proved.code, proved.answer]).toEqual([1, { error: { code: "unreachable", message: "nothing answers on port 9" } }]);
    expect(started.code).not.toBe(0);
    expect(started.stdout + started.stderr).toContain("the login service isn't installed");
    expect([plain.code, plain.stdout]).toEqual([1, ""]);
    expect(plain.stderr).toContain("--json");
  });
});

describe("docsworth service install (CLI)", () => {
  it("refuses to install from source", async () => {
    const e = env();
    const r = await cli(e, ["service", "install", acme()]);
    expect([r.code, r.stderr.trim()]).toEqual([2, "docsworth: install the service from a built docsworth (`npm run build`, then `node dist/cli.js service install`): from source, it would run this checkout's TypeScript"]);
  });
});
