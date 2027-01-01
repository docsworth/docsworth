import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { stateDir } from "../src/core/audit-log.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub } from "./helpers.js";

// A GitHub that can go away, say no and come back while a server runs, over a fake one that knows
// alice, who is on every team and may push, and bob, who is on none and may only read.

/**
 * What a request gets. `up`: the fake GitHub's own answer. A number: that status, and 0 no connection.
 * `silent`: no answer. `stalled-404`: the status, then a body that never ends. `limited`: a 403 that is
 * a rate limit. `sso`: a 403 asking for single sign-on. `page`: a proxy's HTML, as a 200.
 */
export type Answer = "up" | "silent" | "stalled-404" | "limited" | "sso" | "page" | number;
export type Question = "user" | "repo" | "teams";

export const TEAM_WORDS = ["rotate-db-credentials", "svc-ledger", "services/ledger", "knowledge/security", "Rotate", "Ledger"];

export class SwitchableGitHub {
  readonly inner: FakeGitHub;
  /** What each question gets; those not named get `rest`. */
  say: Partial<Record<Question, Answer>> = {};
  rest: Answer = "up";
  readonly requests: { method: string; path: string }[] = [];
  private server: Server | null = null;

  constructor(root: string) {
    this.inner = new FakeGitHub("acme/knowledge", "acme", {
      alice: { login: "alice", teams: ["platform", "payments", "security"], push: true },
      bob: { login: "bob", teams: [], push: false },
      noorg: { login: "noorg", teams: ["platform"], push: true, noReadOrg: true },
    }, root);
  }

  down(answer: Answer = 0): void {
    this.say = {};
    this.rest = answer;
  }
  up(): void {
    this.say = {};
    this.rest = "up";
  }

  private answer(path: string): Answer {
    const asked: Question | null = path === "/user" ? "user" : path === "/user/teams" ? "teams" : path === "/repos/acme/knowledge" ? "repo" : null;
    return (asked && this.say[asked]) ?? this.rest;
  }

  private static made(a: Exclude<Answer, "up" | "silent" | "stalled-404" | 0>): { status: number; headers: Record<string, string>; body: string } {
    const json = { "content-type": "application/json" };
    if (a === "page") return { status: 200, headers: { "content-type": "text/html" }, body: "<html>Sign in to this network</html>" };
    if (a === "limited") return { status: 403, headers: { ...json, "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" }, body: '{"message":"API rate limit exceeded"}' };
    if (a === "sso") return { status: 403, headers: { ...json, "x-github-sso": "required; url=https://github.com/orgs/acme/sso" }, body: '{"message":"Resource protected by organization SAML enforcement"}' };
    return { status: a, headers: json, body: JSON.stringify({ message: `status ${a}` }) };
  }

  /** In this process: GitHub, as a client's `fetch`. */
  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    this.requests.push({ method: init.method ?? "GET", path: u.pathname });
    const a = this.answer(u.pathname);
    if (a === "up") return this.inner.fetch(url, init);
    if (a === 0) throw new TypeError("fetch failed");
    const aborted = () => init.signal!.reason as Error;
    if (a === "silent") return new Promise((_, no) => init.signal!.addEventListener("abort", () => no(aborted())));
    if (a === "stalled-404") return new Response(new ReadableStream({ start: (c) => init.signal!.addEventListener("abort", () => c.error(aborted())) }), { status: 404 });
    const { status, headers, body } = SwitchableGitHub.made(a);
    return new Response(body, { status, headers });
  };

  /** The same over HTTP, for a server in a process of its own: its address. */
  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", async () => {
        const path = new URL(req.url!, "http://x").pathname;
        this.requests.push({ method: req.method!, path });
        const a = this.answer(path);
        if (a === "silent") return;
        if (a === 0) return void req.socket.destroy();
        if (a === "stalled-404") return void res.writeHead(404, { "content-type": "application/json" }).write('{"mess');
        if (a === "up") {
          const r = await this.inner.fetch(`http://fake${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: raw || undefined });
          return void res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text());
        }
        const { status, headers, body } = SwitchableGitHub.made(a);
        res.writeHead(status, headers).end(body);
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

/** examples/acme on GitHub, its policy as given, and a GitHub that can be switched. */
export function acmeWithOutages(policy: string[] = ["github_unreachable: internal"]) {
  const acme = acmeOnGitHub();
  const config = join(acme.root, ".knowledge/config.yaml");
  const base = readFileSync(config, "utf8");
  const setPolicy = (lines: string[]) => writeFileSync(config, lines.length ? `${base}policy:\n${lines.map((l) => `  ${l}\n`).join("")}` : base);
  setPolicy(policy);
  const gh = new SwitchableGitHub(acme.root);
  const note = (state?: string) => join(stateDir(acme.root, state ? { XDG_STATE_HOME: state } : process.env), "github-confirmed.json");
  return {
    root: acme.root,
    gh,
    setPolicy,
    /** Where the note that GitHub confirmed the caller is kept. */
    note,
    cleanup() {
      gh.close();
      rmSync(stateDir(acme.root), { recursive: true, force: true });
      acme.cleanup();
    },
  };
}
