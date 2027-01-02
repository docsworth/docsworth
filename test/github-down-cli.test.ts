import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, type TestContext } from "vitest";
import { addRepo } from "../src/core/service/registry.js";
import { acmeWithOutages } from "./github-down-fixture.js";
import { exitOf, until } from "./helpers.js";

// While GitHub can't be reached, by the real `docsworth mcp`, `serve` and `service run`: each in a
// process of its own, against a GitHub on a port that can go silent, refuse and come back while they
// run. What each kind of answer means is github-down.test.ts's.

const CLI = ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02"];
const PAGE = "rb-rollback-deploy";
const HIDDEN = "rb-rotate-db-creds";
/** A start or a call with a fallback waits 10 s for GitHub, and asks again every 30 s: with Node starting on a busy machine. */
const LIMIT = 170_000;

/** The cases run side by side, so what each cleans up is its own: last made, first gone. */
type Case = Pick<TestContext, "onTestFinished">;

async function world(t: Case, policy?: string[]) {
  const w = acmeWithOutages(policy);
  const later: (() => void | Promise<void>)[] = [w.cleanup];
  t.onTestFinished(async () => {
    for (const c of later.reverse()) await c();
  });
  const dir = mkdtempSync(join(tmpdir(), "docsworth-down-"));
  later.push(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: join(dir, "config"),
    DOCSWORTH_NO_GH_CLI: "1",
    GITHUB_TOKEN: "alice",
    DOCSWORTH_GITHUB_API_URL: await w.gh.listen(),
  };
  return { ...w, env, note: () => w.note(env.XDG_STATE_HOME), later: (c: () => void | Promise<void>) => void later.push(c) };
}
type World = Awaited<ReturnType<typeof world>>;

const over = (client: Client) => async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: LIMIT });
  return r.structuredContent as Record<string, any>;
};

/** `docsworth mcp`, as a client starts it: how long that took, its calls, and what it said on stderr. */
async function mcp(w: World) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...CLI, "mcp", w.root], env: w.env, stderr: "pipe" });
  let stderr = "";
  transport.stderr!.on("data", (d: Buffer) => (stderr += d));
  const client = new Client({ name: "t", version: "1" });
  const began = Date.now();
  w.later(() => client.close());
  const error = await client.connect(transport, { timeout: LIMIT }).then(() => null, (e: Error) => e);
  if (error) await until(() => /^docsworth: .*\n/m.test(stderr), 5_000); // why it ended comes by another pipe
  return { client, call: over(client), error, ms: Date.now() - began, said: () => stderr };
}

/** `docsworth serve`, or the login service: where it listens and its token, or how it ended. */
function listening(w: World, args: string[], at: RegExp): Promise<{ child: ChildProcess; url: string; said: () => string; ms: number }> {
  return new Promise((done, fail) => {
    const began = Date.now();
    const child = spawn(process.execPath, [...CLI, ...args], { env: w.env, stdio: ["ignore", "ignore", "pipe"] });
    w.later(async () => (child.kill("SIGKILL"), void (await exitOf(child))));
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => {
      stderr += d;
      const m = at.exec(stderr);
      if (m) done({ child, url: m[1]!, said: () => stderr, ms: Date.now() - began });
    });
    child.on("exit", (code) => fail(new Error(`exited ${code}: ${stderr}`)));
  });
}
const serve = (w: World) => listening(w, ["serve", w.root, "--port", "0", "--no-open"], / at (http:\/\/127\.0\.0\.1:\d+\/#t=[\w-]{43})\n/);

async function tab(w: World, origin: string, token: string, path = "/mcp") {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(path, origin), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  w.later(() => client.close());
  return over(client);
}

/** Polls `ok` for as long as GitHub's return may take, and says how long it took. */
async function soon(ok: () => Promise<boolean>): Promise<number> {
  const began = Date.now();
  while (Date.now() - began < 90_000) {
    if (await ok()) return Date.now() - began;
    await new Promise((r) => setTimeout(r, 500));
  }
  return Infinity;
}

describe.concurrent("while GitHub can't be reached, by the commands", () => {
  it("mcp starts within 10 s of a GitHub that never answers, gives internal pages, and gives everything once it answers, in the same session", { timeout: LIMIT }, async (t) => {
    const w = await world(t);
    await (await mcp(w)).client.close(); // GitHub confirms alice here
    expect(existsSync(w.note())).toBe(true);
    w.gh.down("silent");
    const down = await mcp(w);
    expect(down.error).toBeNull();
    expect(down.ms).toBeGreaterThan(9_000); // it did ask
    expect(down.ms).toBeLessThan(25_000);
    expect(down.said()).toContain("(github as alice, unconfirmed: GitHub can't be reached, so internal pages only, read-only) over stdio");
    expect(await down.call("read", { id: PAGE })).toMatchObject({ id: PAGE, content: expect.any(String), github_unreachable: { since: expect.any(String) } });
    expect(await down.call("read", { id: HIDDEN })).toMatchObject({ error: { code: "not_found" }, github_unreachable: {} });
    const began = Date.now();
    for (let i = 0; i < 10; i++) await down.call("search", { query: "deploy" });
    expect(Date.now() - began).toBeLessThan(5_000); // none of them waits
    w.gh.up();
    // 30 s to ask again and 10 to hear, as the spec has it; the rest is the machine's.
    expect(await soon(async () => !("github_unreachable" in (await down.call("list"))))).toBeLessThan(60_000);
    expect(await down.call("read", { id: HIDDEN })).toMatchObject({ id: HIDDEN, content: expect.any(String) });
  });

  it("mcp refuses after a no, GitHub answering or not, and after a restart", { timeout: LIMIT }, async (t) => {
    const w = await world(t);
    await (await mcp(w)).client.close();
    w.gh.say = { user: 503, repo: "stalled-404" };
    const no = await mcp(w);
    expect(no.error).not.toBeNull();
    expect(no.said()).toContain("no access to acme/knowledge with this token (GitHub said 404)");
    expect(readdirSync(join(w.note(), "..")).filter((f) => f.startsWith("github-refused-"))).toHaveLength(1);
    w.gh.down();
    const after = await mcp(w);
    expect(after.error).not.toBeNull();
    expect(after.said()).toContain("only to someone GitHub has confirmed on this machine");
  });

  it("mcp with the key off refuses as it did, naming the key; and its events, unconfirmed, say so", { timeout: LIMIT }, async (t) => {
    const w = await world(t, []);
    await (await mcp(w)).client.close();
    w.gh.down(503);
    const off = await mcp(w);
    expect(off.error).not.toBeNull();
    expect(off.said()).toMatch(/^docsworth: could not resolve identity from GitHub: GitHub GET \/user → 503: status 503; a team can have .*policy\.github_unreachable/);
    w.setPolicy(["github_unreachable: internal", "tools:", "  search: { teams: [platform] }"]);
    const on = await mcp(w);
    expect(on.error).toBeNull();
    expect(on.said()).toContain("read-only, and without search, which the policy keeps to some teams)");
    await on.call("list");
    await on.client.close();
    const dir = join(w.note(), "../audit");
    const day = readdirSync(dir).find((f) => f.endsWith(".jsonl"))!;
    const text = readFileSync(join(dir, day), "utf8");
    const actors = text.trim().split("\n").map((l) => JSON.parse(l) as { kind: string; actor: object }).map((e) => [e.kind, "confirmed" in e.actor]);
    // The first start and stop, confirmed; then this one's.
    expect(actors).toEqual([["server_start", false], ["server_stop", false], ["server_start", true], ["tool_call", true], ["server_stop", true]]);
  });

  it("serve starts, answers a tab that was there before GitHub came back, and refuses it once GitHub says no", { timeout: LIMIT }, async (t) => {
    const w = await world(t);
    const first = await serve(w);
    first.child.kill("SIGTERM");
    expect(await exitOf(first.child)).toMatchObject({ code: 0 });
    w.gh.down();
    const down = await serve(w);
    expect(down.ms).toBeLessThan(20_000);
    const [origin, token] = down.url.split("/#t=") as [string, string];
    const call = await tab(w, origin, token);
    expect(await call("ui_capabilities")).toMatchObject({ login: "alice", writes: false, github_unreachable: {} });
    expect(await call("ui_page", { id: PAGE })).toMatchObject({ id: PAGE, github_unreachable: {} });
    expect(await call("ui_page", { id: HIDDEN })).toMatchObject({ error: { code: "not_found" } });
    const repos = async () => ((await (await fetch(new URL("/repos", origin), { headers: { authorization: `Bearer ${token}` } })).json()) as { repos: object[] }).repos[0];
    expect(await repos()).toMatchObject({ state: "ready", login: "alice", github: "unreachable" });
    w.gh.down(404);
    expect(await soon(async () => (await call("ui_page", { id: PAGE })).error?.message?.includes("GitHub said 404") === true)).toBeLessThan(60_000);
    expect(await repos()).not.toHaveProperty("github");
    expect(readdirSync(join(w.note(), "..")).filter((f) => f.startsWith("github-refused-"))).toHaveLength(1);
  });

  /** The login service on a world whose repo GitHub has confirmed alice for, then gone. */
  async function login(t: Case, registry = "") {
    const w = await world(t);
    await (await mcp(w)).client.close();
    // The service takes no token from its environment: gh gives it one.
    const { GITHUB_TOKEN: _, DOCSWORTH_NO_GH_CLI: __, ...env } = w.env;
    const bin = mkdtempSync(join(tmpdir(), "docsworth-gh-"));
    w.later(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho alice\n");
    chmodSync(join(bin, "gh"), 0o755);
    const mine = { ...w, env: { ...env, PATH: `${bin}:${env.PATH}` } as unknown as World["env"] };
    addRepo(w.root, { env: mine.env, name: "acme" });
    if (registry) appendFileSync(join(w.env.XDG_CONFIG_HOME, "docsworth/service.yaml"), registry);
    w.gh.down();
    return listening(mine, ["service", "run", "--port", "0"], /docsworth: serving 1 repo at (http:\/\/127\.0\.0\.1:\d+)\/(?:, for people at .*)?\n/);
  }

  it("the login service starts such a repo, for one person", { timeout: LIMIT }, async (t) => {
    const one = await login(t);
    expect(await soon(async () => one.said().includes("acme: ready (github as alice)"))).toBeLessThan(60_000);
    expect(one.said()).toContain("GitHub can't be reached: answering internal pages only, read-only, until it confirms @alice again");
  });

  it("for a team it starts nothing, and says the key does nothing", { timeout: LIMIT }, async (t) => {
    const team = await login(t, "team:\n  origin: https://docs.example.com\n");
    expect(await soon(async () => team.said().includes("acme: unavailable: could not resolve identity from GitHub"))).toBeLessThan(60_000);
    expect(team.said()).toContain("policy.github_unreachable does nothing on a team server");
    expect(team.said()).not.toContain("acme: ready");
    expect(team.said()).not.toContain("answering internal pages");
  });
});
