import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { defaultAuditDir, stateDir } from "../src/core/audit-log.js";
import { TOKEN_FILE } from "../src/core/serve/token.js";
import { acmeOnGitHub, copyAcme, exitOf, stoppedAt } from "./helpers.js";

// The real `docsworth serve` entry point: argument parsing, identity, the token file, the
// listener and shutdown. The token goes to a temporary state dir. Node runs the CLI itself,
// with no npx, shell or tsx launcher in between, so SIGTERM reaches the server: through
// npx, this test hung on CI's Linux runner (Node 22.12) until it timed out, though it
// passed on macOS.

const CLI = ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve"];

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function env() {
  const state = mkdtempSync(join(tmpdir(), "docsworth-state-"));
  cleanups.push(() => rmSync(state, { recursive: true, force: true }));
  return { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: state, DOCSWORTH_NO_GH_CLI: "1" };
}

/** Starts serve and resolves with the URL it prints (and all it has said so far), or rejects with what it said instead. */
function start(dir: string, e: Record<string, string>, args: string[] = []): Promise<{ child: ChildProcess; url: URL; token: string; said: () => string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...CLI, dir, "--port", "0", ...args], { env: e, stdio: ["ignore", "ignore", "pipe"] });
    cleanups.push(() => void child.kill("SIGKILL"));
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => {
      stderr += d;
      const m = / at (http:\/\/127\.0\.0\.1:\d+\/#t=([A-Za-z0-9_-]{43}))\n/.exec(stderr);
      if (m) done({ child, url: new URL(m[1]!), token: m[2]!, said: () => stderr });
    });
    child.on("exit", (code) => fail(new Error(`exited ${code}: ${stderr}`)));
  });
}

describe("docsworth serve (CLI)", () => {
  it("prints a URL whose token works, keeps the token in the state dir, and stops cleanly", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const e = env();
    const { child, url, token } = await start(acme.root, e);
    expect(url.hostname).toBe("127.0.0.1");

    const transport = new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    const client = new Client({ name: "cli-test", version: "1" });
    await client.connect(transport);
    const caps = await client.callTool({ name: "ui_capabilities", arguments: {} });
    // Local mode writes to the folder, as its local person, whose web app also discards a waiting change.
    expect(caps.structuredContent).toMatchObject({ mode: "local", writes: true, write_tools: ["draft_page", "propose_edit", "report_problem", "ui_comment", "ui_discard", "ui_followed", "ui_move_folder", "ui_restore", "verify"] });
    await client.close();

    const file = join(stateDir(acme.root, { XDG_STATE_HOME: e.XDG_STATE_HOME }), TOKEN_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const printed = spawnSync(process.execPath, [...CLI, acme.root, "--print-token"], { env: e, encoding: "utf8" });
    expect(printed.stdout.trim()).toBe(token);

    const exited = new Promise<number | null>((r) => child.on("exit", r));
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  }, 60_000);

  it("stops cleanly from the moment it says it's serving", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, stringify({ ...(parse(readFileSync(cfg, "utf8")) as object), audit_log: { enabled: true, required: true } }));
    const e = env();
    const child = spawn(process.execPath, [...stoppedAt("docsworth: serving "), ...CLI, acme.root, "--port", "0"], { env: e, stdio: "ignore" });
    cleanups.push(() => void child.kill("SIGKILL"));
    expect(await exitOf(child)).toEqual({ code: 0, signal: null });
    // Killed instead, it would have recorded that it started, and never that it stopped.
    const dir = defaultAuditDir(acme.root, e);
    const kinds = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { kind: string }).kind));
    expect(kinds).toEqual(["server_start", "server_stop"]);
  }, 60_000);

  it("takes --no-open, and from source with its output piped opens nothing (the conditions themselves are shouldOpen's tests)", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    for (const args of [[], ["--no-open"]]) {
      const { child, said } = await start(acme.root, env(), args);
      await new Promise((r) => setTimeout(r, 300));
      expect(said(), args.join(" ")).not.toContain("opening it in your browser");
      const exited = new Promise<number | null>((r) => child.on("exit", r));
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
    }
  }, 60_000);

  it("refuses to start in GitHub mode without a token, before listening", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const e = env();
    const r = spawnSync(process.execPath, [...CLI, acme.root, "--port", "0"], { env: e, encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("github.repo is acme/knowledge, so a GitHub token is required");
    expect(r.stderr).not.toContain("http://127.0.0.1");
  }, 60_000);

  it("sends no token to an API only the config names, and doesn't listen", async () => {
    const seen: string[] = [];
    const elsewhere = createServer((req, res) => {
      seen.push(req.headers.authorization ?? "");
      res.writeHead(401, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => elsewhere.close(() => r())));
    const branch = acmeOnGitHub();
    cleanups.push(branch.cleanup);
    const cfg = join(branch.root, ".knowledge/config.yaml");
    const api = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
    const text = readFileSync(cfg, "utf8").replace("repo: acme/knowledge", `repo: acme/knowledge\n  api_url: ${api}`);
    expect(text).toContain(`api_url: ${api}`);
    writeFileSync(cfg, text);
    // Async, so this process's server can answer if serve does ask it.
    const r = await new Promise<{ status: number | null; stderr: string }>((done) => {
      const child = spawn(process.execPath, [...CLI, branch.root, "--port", "0"], { env: { ...env(), GITHUB_TOKEN: "alice" }, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr!.on("data", (d: Buffer) => (stderr += d));
      child.on("close", (status) => done({ status, stderr }));
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("isn't github.com's API, and Docsworth sends your token only there or to DOCSWORTH_GITHUB_API_URL");
    expect(r.stderr).not.toContain("/#t="); // the URL serve prints once it listens
    expect(seen).toEqual([]);
  }, 60_000);

  it("refuses an extension id that isn't one", () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const r = spawnSync(process.execPath, [...CLI, acme.root, "--allow-extension", "not-an-id"], { env: env(), encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("expected an extension id: 32 letters a to p");
  }, 60_000);
});
