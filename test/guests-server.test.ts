import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { AuditLog, type AuditEvent, type AuditSink } from "../src/core/audit-log.js";
import { COMMENTS_BRANCH, commentsPath, parseComments } from "../src/core/comments.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { ManagedRepo } from "../src/core/serve/repo-host.js";
import { startServer } from "../src/core/serve/server.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import type { TeamConfig } from "../src/core/service/registry.js";
import { PeopleStore } from "../src/core/team/people.js";
import { teamRepo, teamServer } from "../src/core/team/serve.js";
import { CommentLimit, COMMENTS_A_MINUTE } from "../src/core/team/writes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW } from "./helpers.js";

// Guests, end to end on a team server: two repositories wired as `docsworth service run` wires them, the server's own
// account and its people on the fake GitHub, and requests over HTTP. The admin lets a guest in; they read, comment and
// report; GitHub is never asked who they are; and what ends their access ends it at the next request, in an open session.

const SERVER = "docsbot";
const SERVER_TOKEN = "s".repeat(43);
const ORIGIN = "https://docs.example.com";
const HOST = "docs.example.com";
const DAY = 86_400_000;
const PAGE = "rb-deploy-prod";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

class MemorySink implements AuditSink {
  readonly name = "memory";
  readonly required = true;
  readonly events: AuditEvent[] = [];
  fail = false;
  async write(e: AuditEvent): Promise<void> {
    if (this.fail) throw new Error("the disk is full");
    this.events.push(e);
  }
}

const setGuests = (root: string, on: boolean) => {
  const config = join(root, ".knowledge/config.yaml");
  writeFileSync(config, `${readFileSync(config, "utf8").replace(/\npolicy:\n {2}guests: \w+\n?$/, "\n").trimEnd()}\npolicy:\n  guests: ${on ? "internal" : "none"}\n`);
};

async function server(takes: { alpha: boolean; beta: boolean | "down" } = { alpha: true, beta: false }) {
  const clock = { now: NOW.getTime() };
  const dir = mkdtempSync(join(tmpdir(), "docsworth-guests-server-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const people = new PeopleStore(join(dir, "service"), { idleDays: 400, clock: () => clock.now });
  const log: string[] = [];
  const limit = new CommentLimit(() => clock.now);
  const repos = (["alpha", "beta"] as const).map((name) => {
    const slug = name === "alpha" ? "acme/knowledge" : "acme/other";
    const acme = acmeOnGitHub(slug);
    cleanups.push(acme.cleanup);
    setGuests(acme.root, takes[name] !== false);
    const gh = new FakeGitHub(slug, "acme", { [SERVER]: { login: SERVER, teams: [], push: true }, alice: { login: "alice", teams: ["platform"], push: true, id: 1001 } }, acme.root);
    const sink = new MemorySink();
    const who: Identity = { mode: "github", login: SERVER, teams: new Set(), repoAccess: true, canWrite: true };
    const client = new GitHubClient(SERVER, { fetch: gh.fetch, sleep: async () => {} });
    const identity = { get: async () => who, fresh: async () => who, github: client };
    const audit = new AuditLog([sink], { session: "svc", server: { version: "0", repo: slug, commit: null } });
    const host = new ManagedRepo(name, {
      start: async () => {
        if (name === "beta" && takes.beta === "down") throw new Error("not today");
        const config = loadConfig(acme.root);
        let sessions!: SessionTable;
        const parts = teamRepo({
          config,
          server: identity,
          who,
          stateDir: join(dir, name),
          loaded: () => {
            const l = sessions.loader.current();
            return [l.repo, l.mirror];
          },
          comments: { teams: () => [], limit },
          guest: (id) => people.letInNow(id),
          log: (m) => log.push(m),
          clock: () => clock.now,
        });
        sessions = new SessionTable({ root: acme.root, identity, who, audit, includeQueries: false, now: () => NOW, log: () => {}, personIdentity: parts.personIdentity, teamWrites: parts.teamWrites, pin: parts.pin });
        await parts.prove();
        return { sessions, who, audit, team: parts.team, stop: () => sessions.close() };
      },
    });
    return { name, root: acme.root, gh, sink, host };
  });
  const config: TeamConfig = { origin: ORIGIN, host: HOST, tokenIdleDays: 400, inviteHours: 24 };
  const s = await startServer({ repos: repos.map((r) => r.host), port: 0, token: SERVER_TOKEN, extensions: new Set(), webRoot: null, log: (m) => log.push(m), team: teamServer({ config, people, hosts: repos.map((r) => r.host) }) });
  cleanups.push(() => s.close());
  for (const r of repos) await r.host.ready();
  for (const r of repos) r.gh.requests.length = 0;
  const [alpha, beta] = repos as [(typeof repos)[number], (typeof repos)[number]];
  const port = s.port;

  const http = (path: string, o: { token?: string; body?: unknown; team?: boolean; headers?: Record<string, string>; method?: string } = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; json: any }>((done, fail) => {
      const body = o.body === undefined ? undefined : JSON.stringify(o.body);
      const headers: Record<string, string> = { host: o.team ? HOST : `127.0.0.1:${port}`, ...(o.team ? { origin: ORIGIN } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...o.headers };
      const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (body ? "POST" : "GET"), headers }, (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d));
        res.on("end", () => {
          const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
          let json: unknown = null;
          try {
            json = JSON.parse(data);
          } catch {
            /* not JSON */
          }
          done({ status: res.statusCode!, headers: res.headers, json });
        });
      });
      req.on("error", fail);
      req.end(body);
    });
  const admin = (path: string, body?: unknown) => http(path, { token: SERVER_TOKEN, body });
  const claim = (link: string, client = "web") => http("/invite/claim", { team: true, body: { code: link.split("#i=")[1], client, label: "Safari on iPhone" } });
  /** A session of the token's on a repo: its tools, by name and as called. */
  const session = async (token: string, repo = "alpha") => {
    const mcp = { accept: "application/json, text/event-stream" };
    const init = await http(`/r/${repo}/mcp`, { token, headers: mcp, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "docsworth-web", version: "1" } } } });
    if (init.status !== 200) return { refused: init } as never;
    const sid = init.headers["mcp-session-id"] as string;
    const send = (method: string, params: unknown = {}) => http(`/r/${repo}/mcp`, { token, headers: { ...mcp, "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" }, body: { jsonrpc: "2.0", id: 2, method, params } });
    return {
      send,
      tools: async () => ((await send("tools/list")).json.result.tools as { name: string }[]).map((t) => t.name).sort(),
      call: async (name: string, args: object = {}) => {
        const r = await send("tools/call", { name, arguments: args });
        return r.status === 200 ? (r.json.result?.structuredContent ?? r.json.result ?? r.json.error) : { status: r.status, ...r.json };
      },
    };
  };
  /** Lets `name` in, and connects a browser as them. */
  const guest = async (name = "Sam Lee", more: object = {}) => {
    const inv = await admin("/admin/invite", { guest: name, ...more });
    expect(inv.json).toMatchObject({ guest: name });
    return (await claim(inv.json.link)).json.token as string;
  };
  return { alpha, beta, people, clock, log, http, admin, claim, session, guest };
}

const refused = (code: string, message: string | RegExp) => ({ error: { code, message: typeof message === "string" ? message : expect.stringMatching(message) } });

describe("the admin lets a guest in", () => {
  it("into the one repository that takes guests, and says what they can read, until when", async () => {
    const t = await server();
    const r = await t.admin("/admin/invite", { guest: " Sam  Lee " });
    expect(r).toMatchObject({ status: 200, json: { guest: "Sam Lee", repos: ["alpha"], link: expect.stringMatching(/^https:\/\/docs\.example\.com\/#i=/), until: new Date(t.clock.now + 90 * DAY).toISOString(), since: new Date(t.clock.now).toISOString() } });
    expect(r.json).not.toHaveProperty("renewed");
    expect(t.people.guests()[0]).toMatchObject({ repos: ["acme/knowledge"], by: userInfo().username });
    expect((await t.admin("/admin/invite", { guest: "sam lee", days: 30 })).json).toMatchObject({ guest: "Sam Lee", renewed: true, until: new Date(t.clock.now + 30 * DAY).toISOString() });
    expect(t.log.filter((l) => /let in|renewed/.test(l))).toEqual(["let in Sam Lee (guest), to read alpha until 2027-01-31", "renewed Sam Lee (guest), to read alpha until 2026-12-02"]);
  });

  it("into none that goes unsaid while one is down: it may take guests, and a renewal would drop it without a word", async () => {
    const t = await server({ alpha: true, beta: "down" });
    expect(await t.admin("/admin/invite", { guest: "Sam" })).toEqual(expect.objectContaining({ status: 400, json: refused("choose_repo", "beta hasn't started, so whether guests may read it can't be told: name the repositories this guest may read (alpha takes guests)") }));
    expect(await t.admin("/admin/invite", { guest: "Sam", repos: ["beta"] })).toEqual(expect.objectContaining({ status: 503, json: refused("unavailable", "beta hasn't started, so whether it takes guests can't be told: see `docsworth service status`, then try again") }));
    expect(t.people.guests()).toEqual([]);
    expect((await t.admin("/admin/invite", { guest: "Sam", repos: ["alpha"] })).json).toMatchObject({ repos: ["alpha"] });
    setGuests(t.alpha.root, false);
    expect((await t.admin("/admin/invite", { guest: "Ana" })).json).toEqual(refused("choose_repo", "beta hasn't started, so whether guests may read it can't be told: name the repositories this guest may read"));
  });

  it("only into repositories that take them, named where there are several", async () => {
    const t = await server({ alpha: true, beta: true });
    expect((await t.admin("/admin/invite", { guest: "Sam" })).json).toEqual(refused("choose_repo", "several repositories here take guests (alpha, beta): name those this guest may read"));
    expect((await t.admin("/admin/invite", { guest: "Sam", repos: ["beta", "gamma"] })).json).toEqual(refused("unknown_repo", "no repository here is named gamma; those that take guests: alpha, beta"));
    expect((await t.admin("/admin/invite", { guest: "Sam", repos: ["beta"] })).json).toMatchObject({ repos: ["beta"] });
    expect(t.people.guests()).toHaveLength(1);
    setGuests(t.beta.root, false);
    expect((await t.admin("/admin/invite", { guest: "Ana", repos: ["beta"] })).json).toEqual(refused("no_guests", /^beta doesn't take guests: set `guests: internal` under `policy`/));
    setGuests(t.alpha.root, false);
    expect((await t.admin("/admin/invite", { guest: "Ana" })).json).toEqual(refused("no_guests", /^no repository here takes guests: set `guests: internal`/));
    expect(t.people.guests()).toHaveLength(1);
  });

  it.each([
    [{ guest: "@sam" }, "a guest's name is 1 to 60 letters, digits, spaces and `. , ' -`, and starts with a letter or a digit"],
    [{ guest: 7 }, "a guest's name is 1 to 60 letters, digits, spaces and `. , ' -`, and starts with a letter or a digit"],
    [{ guest: "Sam", days: 0 }, "a guest is let in for a whole number of days, 1 to 365"],
    [{ guest: "Sam", days: 366 }, "a guest is let in for a whole number of days, 1 to 365"],
    [{ guest: "Sam", days: 1.5 }, "a guest is let in for a whole number of days, 1 to 365"],
    [{ guest: "Sam", hours: 200 }, "an invite works for more than 0 and at most 168 hours"],
    [{ guest: "Sam", repos: "alpha" }, "`repos` is a list of repositories' names"],
  ])("refuses %j", async (body, why) => {
    const t = await server();
    expect(await t.admin("/admin/invite", body)).toMatchObject({ status: 400, json: refused("invalid", why) });
    expect(t.people.guests()).toEqual([]);
  });

  it("not where the audit log can't record it, and nobody else may", async () => {
    const t = await server();
    t.alpha.sink.fail = true;
    expect(await t.admin("/admin/invite", { guest: "Sam" })).toMatchObject({ status: 503, json: refused("unavailable", /^the audit log couldn't record the invite, so none was made/) });
    expect(t.people.guests()).toEqual([]);
    t.alpha.sink.fail = false;
    const token = await t.guest();
    expect((await t.http("/admin/invite", { token, body: { guest: "Ana" } })).status).toBe(401);
  });
});

describe("a guest", () => {
  it("reads, and nothing is asked of GitHub about them", async () => {
    const t = await server();
    const token = await t.guest();
    expect((await t.http("/me", { token, team: true })).json).toEqual({ login: null, guest: "Sam Lee", until: new Date(t.clock.now + 90 * DAY).toISOString(), repos: [{ name: "alpha", access: "read" }] });
    expect((await t.http("/repos", { token, team: true })).json).toEqual({ repos: [{ name: "alpha", state: "ready", access: "read" }] });
    const s = await t.session(token);
    expect(await s.call("ui_page", { id: PAGE })).toMatchObject({ id: PAGE, content: expect.stringContaining("Shipyard") });
    // A team's page answers as one that isn't there.
    const [hidden, none] = [JSON.stringify(await s.call("ui_page", { id: "pol-db-creds" })), JSON.stringify(await s.call("ui_page", { id: "pol-no-such" }))];
    expect(hidden).toContain("no page with id");
    expect(hidden.replaceAll("pol-db-creds", "ID")).toBe(none.replaceAll("pol-no-such", "ID"));
    expect(t.alpha.gh.requests).toEqual([]);
  });

  it("has the guests' tools and no other, and another repository is one that isn't there", async () => {
    const t = await server();
    const token = await t.guest();
    const s = await t.session(token);
    expect(await s.tools()).toEqual(["ui_attachment", "ui_backlinks", "ui_byline", "ui_capabilities", "ui_comment", "ui_comments", "ui_filters", "ui_folder", "ui_for_you", "ui_graph", "ui_history", "ui_links_out", "ui_overview", "ui_page", "ui_pages", "ui_related", "ui_search", "ui_titles", "ui_tree"]);
    for (const tool of ["read", "search", "propose_edit", "ui_sources", "check_pr"]) expect(JSON.stringify(await s.call(tool, { id: PAGE, query: "x", pr_number: 1, reason: "x", append: "x" })), tool).toMatch(/disabled|not found/);
    const [beta, none] = [(await t.session(token, "beta")) as never as { refused: { status: number; json: unknown } }, (await t.session(token, "gamma")) as never as { refused: { status: number; json: unknown } }];
    expect([beta.refused.status, JSON.stringify(beta.refused.json).replace("beta", "gamma")]).toEqual([404, JSON.stringify(none.refused.json)]);
  });

  it("comments and reports a problem under their name, as the server's account writes it, crediting no one", async () => {
    const t = await server();
    const s = await t.session(await t.guest());
    const before = new Set(t.alpha.gh.commits.keys());
    const done = await s.call("ui_comment", { id: PAGE, action: "add", text: "Step 3 didn't work for me.", problem: true });
    expect(done).toMatchObject({ id: PAGE, comment: expect.stringMatching(/^[0-9a-f]{16}$/), commit: expect.any(String) });
    const file = parseComments(Buffer.from(t.alpha.gh.file(commentsPath(PAGE), COMMENTS_BRANCH)!), PAGE)!;
    const { id } = t.people.guests()[0]!;
    expect(file.comments[0]).toMatchObject({ by: { name: "Sam Lee", guest: id }, problem: true });
    const made = [...t.alpha.gh.commits].filter(([sha]) => !before.has(sha)).map(([, c]) => c.message);
    expect(made.length).toBeGreaterThan(0);
    for (const m of made) expect(m).not.toMatch(/Co-authored-by|Sam/);
    expect(t.alpha.gh.violations).toEqual([]);
    expect((await s.call("ui_comments", { id: PAGE })).threads[0]).toMatchObject({ by: "Sam Lee (guest)", mine: true, can_edit: true, problem: true });
  });

  it("is refused a change to a page, and GitHub is asked nothing", async () => {
    const t = await server();
    const s = await t.session(await t.guest());
    for (const [tool, args] of [["propose_edit", { id: PAGE, append: "x", reason: "x" }], ["verify", { id: PAGE }], ["draft_page", { type: "guide", title: "x", owner_team: "platform", body: "# x\n", reason: "x" }], ["ui_move_folder", { from: "runbooks", to: "x" }]] as const) await s.call(tool, args);
    expect(t.alpha.gh.requests).toEqual([]);
    expect(t.alpha.gh.pulls).toEqual([]);
  });

  it("may make no more comments a minute than anyone, counted as theirs alone", async () => {
    const t = await server();
    const [sam, ana] = [await t.session(await t.guest("Sam")), await t.session(await t.guest("Ana"))];
    for (let i = 0; i < COMMENTS_A_MINUTE; i++) expect(await sam.call("ui_comment", { id: PAGE, action: "add", text: `n ${i}` })).toHaveProperty("comment");
    expect(JSON.stringify(await sam.call("ui_comment", { id: PAGE, action: "add", text: "one more" }))).toContain("comments in a minute, the most one person can make here");
    expect(await ana.call("ui_comment", { id: PAGE, action: "add", text: "mine" })).toHaveProperty("comment");
  });

  it("connects another browser by a link of their own, and never the extension, which doesn't use it up", async () => {
    const t = await server();
    const inv = await t.admin("/admin/invite", { guest: "Sam Lee" });
    expect(await t.claim(inv.json.link, "extension")).toMatchObject({ status: 409, json: refused("browser_only", "this invite is for a guest, who reads in a browser: open the link there. It hasn't been used") });
    const claimed = await t.claim(inv.json.link);
    expect(claimed.json).toEqual({ token: expect.stringMatching(/^dwp_/), login: null, guest: "Sam Lee" });
    const mine = await t.http("/me/invite", { token: claimed.json.token, team: true, method: "POST" });
    expect((await t.claim(mine.json.link, "extension")).status).toBe(409);
    expect((await t.claim(mine.json.link)).json).toMatchObject({ guest: "Sam Lee" });
  });
});

describe("what ends a guest's access, in a session that's open", () => {
  const closed = async (t: Awaited<ReturnType<typeof server>>, end: () => unknown, how: object) => {
    const token = await t.guest("Sam Lee", { days: 10 });
    const s = await t.session(token);
    expect(await s.call("ui_page", { id: PAGE })).toHaveProperty("content");
    await end();
    expect(await s.call("ui_page", { id: PAGE })).toMatchObject(how);
    expect(await s.call("ui_comment", { id: PAGE, action: "add", text: "still here?" })).not.toHaveProperty("comment");
    return token;
  };

  it("is their end, at which the log says so", async () => {
    const t = await server();
    const token = await closed(t, () => (t.clock.now += 10 * DAY), { status: 401, error: { code: "token_expired", message: "your access as a guest has ended: ask for a new invite" } });
    expect((await t.http("/me", { token, team: true })).status).toBe(401);
    expect(t.alpha.sink.events.filter((e) => e.kind === "team").map((e) => e.detail?.step)).toEqual(["invited", "claimed", "expired"]);
  });

  it("is on the record where nobody used their browser after it, once they're renewed", async () => {
    const t = await server();
    const token = await t.guest("Sam Lee", { days: 10 });
    t.clock.now += 11 * DAY;
    await t.admin("/admin/invite", { guest: "Sam Lee" });
    expect(t.alpha.sink.events.filter((e) => e.kind === "team").map((e) => [e.detail?.step, e.detail?.token])).toEqual([["invited", undefined], ["claimed", token.slice(4, 16)], ["invited", undefined], ["expired", token.slice(4, 16)]]);
  });

  it("is the admin's revoke, by name, after which the next of that name is someone else", async () => {
    const t = await server();
    await closed(t, async () => expect((await t.admin("/admin/revoke", { guest: "sam lee" })).json.revoked).toHaveLength(1), { status: 401 });
    expect(await t.admin("/admin/revoke", { guest: "Sam Lee" })).toMatchObject({ status: 404, json: refused("not_found", "no guest here has that name") });
    expect(t.log).toContainEqual(expect.stringMatching(/^revoked Sam Lee \(guest\): 1 token \(.{12}\) and any invite outstanding; their sessions are closed$/));
  });

  it("is the repository no longer taking guests", async () => {
    const t = await server();
    await closed(t, () => setGuests(t.alpha.root, false), { error: { code: "unknown_repo" } });
  });

  it("is a renewal that leaves the repository out", async () => {
    const t = await server({ alpha: true, beta: true });
    const token = await t.guest("Sam Lee", { repos: ["alpha"] });
    const s = await t.session(token);
    await t.admin("/admin/invite", { guest: "Sam Lee", repos: ["beta"] });
    expect(await s.call("ui_page", { id: PAGE })).toMatchObject({ error: { code: "unknown_repo" } });
    expect(await (await t.session(token, "beta")).call("ui_page", { id: PAGE })).toHaveProperty("content");
  });
});

describe("the records", () => {
  it("name the guest in every event of theirs, and never the server's own user", async () => {
    const t = await server();
    const token = await t.guest();
    const s = await t.session(token);
    await s.call("ui_page", { id: PAGE });
    await s.call("ui_comment", { id: PAGE, action: "add", text: "Hm." });
    await t.http("/me/invite", { token, team: true, method: "POST" });
    await t.http("/me/revoke", { token, team: true, method: "POST" });
    const { id } = { id: t.alpha.sink.events.find((e) => e.kind === "team")!.detail!.guest as string };
    const theirs = { login: null, guest: { id, name: "Sam Lee" }, mode: "github", teams: [], token: token.slice(4, 16), via: "team" };
    const calls = t.alpha.sink.events.filter((e) => e.kind === "tool_call" || e.kind === "tool_intent");
    expect(calls.map((e) => e.tool)).toEqual(["ui_page", "ui_comment", "ui_comment"]);
    for (const e of calls) expect(e.actor).toEqual(theirs);
    const steps = t.alpha.sink.events.filter((e) => e.kind === "team");
    expect(steps.map((e) => [e.detail!.step, e.actor?.login ?? null, e.actor?.guest?.name])).toEqual([
      ["invited", userInfo().username, undefined],
      ["claimed", null, "Sam Lee"],
      ["self_invited", null, "Sam Lee"],
      ["revoked", null, "Sam Lee"],
    ]);
    for (const e of steps) expect(e.detail).toMatchObject({ guest: id, name: "Sam Lee" });
    for (const e of steps) expect(e.detail).not.toHaveProperty("user_id");
  });

  it("list guests apart from people on GitHub, with what they read and until when", async () => {
    const t = await server();
    await t.admin("/admin/invite", { login: "alice" });
    expect((await t.admin("/admin/people")).json).not.toHaveProperty("guests");
    const token = await t.guest("Sam Lee", { days: 10 });
    const { people, guests } = (await t.admin("/admin/people")).json;
    expect(people.map((p: { login: string }) => p.login)).toEqual(["alice"]);
    expect(guests).toEqual([
      { name: "Sam Lee", repos: [{ name: "alpha", access: "read" }], let_into: ["acme/knowledge"], since: expect.any(String), by: userInfo().username, until: new Date(t.clock.now + 10 * DAY).toISOString(), tokens: [expect.objectContaining({ id: token.slice(4, 16), client: "web", label: "Safari on iPhone" })], invite: null },
    ]);
    t.clock.now += 11 * DAY;
    expect((await t.admin("/admin/people")).json.guests[0]).toMatchObject({ ended: true, repos: [] });
  });

  it("revoke a login that a guest's name is, and not the guest", async () => {
    const t = await server();
    await t.admin("/admin/invite", { login: "alice" });
    await t.guest("alice");
    await t.admin("/admin/revoke", { target: "alice" });
    expect(t.people.guests()).toHaveLength(1);
    expect(t.people.list()).toMatchObject({ tokens: [{ guest: { name: "alice" } }], invites: [] });
  });
});
