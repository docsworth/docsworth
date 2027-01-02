import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { COMMENTS_BRANCH } from "../src/core/comments.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { RebuildingIdentity } from "../src/core/serve/rebuilding-identity.js";
import { loadRepo } from "../src/core/repo.js";
import { ManagedRepo } from "../src/core/serve/repo-host.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import { RepoChanged } from "../src/core/errors.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { PeopleStore } from "../src/core/team/people.js";
import { COMMENT_TEAMS_MAX, TeamRepoError, teamRepo, teamServer } from "../src/core/team/serve.js";
import { CommentLimit } from "../src/core/team/writes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW, overHttp } from "./helpers.js";

// What `service run` adds to each repo in team mode (R18): the server's account proves it can
// read the org's teams, every team the repo names is read once at start, and one it can't list
// is a warning for the admin. The server answers each person's access from the started repo.

const SERVER = "docsbot";
const SERVER_WHO: Identity = { mode: "github", login: SERVER, teams: new Set(), repoAccess: true, canWrite: true };
const NO_COMMENTS = { teams: () => [], limit: new CommentLimit() };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function fixture(server: Partial<{ noReadOrg: boolean }> = {}) {
  const acme = acmeOnGitHub();
  cleanups.push(acme.cleanup);
  const gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      [SERVER]: { login: SERVER, teams: [], push: true, ...server },
      alice: { login: "alice", teams: ["platform"], push: true, id: 1001 },
      carol: { login: "carol", teams: [], push: false, access: false, id: 1005 },
    },
    acme.root,
  );
  const state = mkdtempSync(join(tmpdir(), "docsworth-team-serve-"));
  cleanups.push(() => rmSync(state, { recursive: true, force: true }));
  const client = new GitHubClient(SERVER, { fetch: gh.fetch, sleep: async () => {} });
  const config = loadConfig(acme.root);
  const repo = loadRepo(acme.root);
  const parts = (who: Identity = SERVER_WHO) =>
    teamRepo({ config, server: { get: async () => who, fresh: async () => who, github: client }, who, stateDir: state, loaded: () => [repo, []], comments: NO_COMMENTS, guest: () => null });
  return { gh, root: acme.root, state, parts, config };
}

/** Member-list reads so far. */
const listed = (gh: FakeGitHub) => gh.requests.filter((q) => /\/teams\/[^/]+\/members$/.test(q.path)).map((q) => q.path.split("/")[4]);

describe("a repo in team mode, as the server's account starts it (R18)", () => {
  it("reads every team the repo names once at start, and warns of one it can't list", async () => {
    const f = fixture();
    f.gh.hiddenTeams.add("security");
    const p = f.parts();
    await p.prove();
    expect(listed(f.gh).sort()).toEqual(["devex", "payments", "platform", "security", "sre"]);
    expect(p.team.warnings()).toEqual([
      "the server's account can't list @acme/security (a secret team it isn't on, or one that doesn't exist), so its pages are hidden from everyone",
    ]);
  });

  it("refuses to serve people without read:org, saying so", async () => {
    const f = fixture({ noReadOrg: true });
    await expect(f.parts().prove()).rejects.toThrow(
      new TeamRepoError("the server's account (docsbot) can't read @acme's teams: its token needs read:org, or every person's team pages would be hidden"),
    );
  });

  it("refuses a repo the server doesn't serve as a GitHub account", () => {
    const f = fixture();
    const local: Identity = { mode: "local", login: null, teams: new Set(), repoAccess: true, canWrite: true };
    expect(() => f.parts(local)).toThrow(new TeamRepoError("team mode serves only a GitHub repository, as the server's account: set github.repo in .knowledge/config.yaml"));
  });

  it("answers a login's user, and none for an organization or a login GitHub doesn't know", async () => {
    const f = fixture();
    const { team } = f.parts();
    expect(await team.user("Alice")).toEqual({ id: 1001, login: "alice" });
    expect(await team.user("acme")).toBeNull();
    expect(await team.user("nobody-here")).toBeNull();
  });
});

describe("teams that only comments name", () => {
  const SEEN = (id: Identity) => [[...id.teams], [...(id.commentTeams ?? [])]];
  function commented(teams: string[] | (() => string[]), during: (url: string, pass: (ms: number) => void) => unknown = () => {}) {
    const f = fixture();
    f.gh.users.alice!.teams.push("old-team");
    const log: string[] = [];
    let clock = 0;
    const p = teamRepo({
      config: f.config,
      server: { get: async () => SERVER_WHO, fresh: async () => SERVER_WHO, github: new GitHubClient(SERVER, { fetch: async (url: string, init?: RequestInit) => (await during(url, (ms) => (clock += ms)), f.gh.fetch(url, init)), sleep: async () => {} }) },
      who: SERVER_WHO,
      stateDir: f.state,
      loaded: () => [loadRepo(f.root), []],
      comments: { teams: typeof teams === "function" ? teams : () => teams, limit: new CommentLimit() }, guest: () => null,
      log: (m) => log.push(m),
      clock: () => clock,
    });
    return { ...f, p, log, alice: () => p.personIdentity({ userId: 1001, login: "alice", tokenId: "t" }), later: (ms = 3_600_000) => (clock += ms) };
  }

  it("are looked up apart from the pages' teams, never warned about, and never read past the cache for a write", async () => {
    const f = commented(["old-team", "platform", "renamed-since"]);
    f.gh.hiddenTeams.add("renamed-since");
    await f.p.prove();
    expect(listed(f.gh)).not.toContain("old-team");
    const alice = f.alice();
    expect(SEEN(await alice.get())).toEqual([["platform"], ["old-team"]]);
    expect(f.p.team.warnings()).toEqual([]);
    const asked = listed(f.gh).filter((t) => t === "old-team").length;
    await alice.fresh();
    expect(listed(f.gh).filter((t) => t === "old-team").length).toBe(asked);
  });

  it("one GitHub won't answer for hides comments and refuses nothing", async () => {
    const f = commented(["old-team"]);
    f.gh.faults.push({ method: "GET", path: /\/teams\/old-team\/members/, when: "before", status: 500 }, { method: "GET", path: /\/teams\/old-team\/members/, when: "before", status: 500 }, { method: "GET", path: /\/teams\/old-team\/members/, when: "before", status: 500 }, { method: "GET", path: /\/teams\/old-team\/members/, when: "before", status: 500 });
    expect(SEEN(await f.alice().get())).toEqual([["platform"], []]);
  });

  it("nor does the comments' own reading, where it throws", async () => {
    const f = commented(() => {
      throw new Error("git is gone");
    });
    expect(SEEN(await f.alice().get())).toEqual([["platform"], []]);
  });

  it("nor do lists that pass the window while another is read: a write goes on without them", async () => {
    const teams = ["old-team"];
    const f = commented(teams, (url, pass) => url.includes("/teams/new-team/") && pass(2000));
    const alice = f.alice();
    expect(SEEN(await alice.get())).toEqual([["platform"], ["old-team"]]);
    teams.push("new-team");
    f.later(f.config.policy.identity_cache_seconds * 1000 - 1000);
    expect(SEEN(await alice.fresh())).toEqual([["platform"], []]);
  });

  it.each([
    ["it's waited for briefly, and shown soon after it answers", 0, 4, 2],
    ["nor for longer than the person's own reads can spare", 296, 1, 2],
  ])("nor does one GitHub is slow to answer for: %s", async (_, own, waits, more) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const f = commented(["old-team"], (url, pass) => {
        if (/\/user\/1001$/.test(url)) pass(own * 1000);
        return url.includes("/teams/old-team/") ? new Promise((r) => setTimeout(r, 20_000)) : undefined;
      });
      expect(f.config.policy.identity_cache_seconds).toBe(300);
      const alice = f.alice();
      const seconds = async (n: number) => {
        for (let i = 0; i < n; i++) {
          f.later(1000);
          await vi.advanceTimersByTimeAsync(1000);
        }
      };
      const asked = () => {
        const got: { is?: unknown } = {};
        alice.get().then((id) => (got.is = SEEN(id)), (err: Error) => (got.is = err.message));
        return got;
      };
      const first = asked();
      await seconds(waits);
      expect(first.is).toBeUndefined();
      await seconds(more);
      expect(first.is).toEqual([["platform"], []]);
      if (own) return;
      await seconds(30);
      const next = asked();
      await seconds(1);
      expect(next.is).toEqual([["platform"], ["old-team"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("past fifty aren't, those GitHub has listed before kept first, and the log says how many", async () => {
    const made = Array.from({ length: COMMENT_TEAMS_MAX }, (_, i) => `aaa-${i}`);
    const teams = ["old-team"];
    const f = commented(teams);
    const alice = f.alice();
    await alice.get();
    teams.unshift(...made); // someone with push writes fifty names that are read before it
    f.later();
    expect(SEEN(await alice.get())).toEqual([["platform"], ["old-team"]]);
    expect(new Set(listed(f.gh).filter((t) => t!.startsWith("aaa-"))).size).toBe(COMMENT_TEAMS_MAX - 1);
    expect(f.log).toEqual(["acme/knowledge's comments name 51 teams that no page or policy does; only 50 are looked up, so 1 teams' comments are hidden from everyone"]);
  });
});

describe("a config that comes to name another repository (R16, R21)", () => {
  /** A repo served as `service run` serves it: the sessions' loader pinned to the repo people are checked on. */
  async function pinned() {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub("acme/knowledge", "acme", { [SERVER]: { login: SERVER, teams: [], push: true }, alice: { login: "alice", teams: ["platform"], push: true, id: 1001 } }, acme.root);
    const state = mkdtempSync(join(tmpdir(), "docsworth-team-serve-"));
    cleanups.push(() => rmSync(state, { recursive: true, force: true }));
    let after: ((url: string) => void) | null = null;
    const fetch = async (url: string, init?: RequestInit) => {
      const r = await gh.fetch(url, init);
      after?.(String(url));
      return r;
    };
    const client = new GitHubClient(SERVER, { fetch, sleep: async () => {} });
    let loader!: RepoLoader;
    const parts = teamRepo({
      config: loadConfig(acme.root),
      server: { get: async () => SERVER_WHO, fresh: async () => SERVER_WHO, github: client },
      who: SERVER_WHO,
      stateDir: state,
      loaded: () => {
        const l = loader.current();
        return [l.repo, l.mirror];
      },
      comments: NO_COMMENTS, guest: () => null,
    });
    loader = new RepoLoader(acme.root, { now: () => NOW, pin: parts.pin });
    cleanups.push(() => loader.close());
    await parts.prove();
    const alice = { userId: 1001, login: "alice", tokenId: "tok" };
    const service = new KnowledgeService(acme.root, parts.personIdentity(alice), () => NOW, loader, parts.teamWrites(alice));
    const cfg = join(acme.root, ".knowledge/config.yaml");
    /** The checkout's config comes to name another repository (a merged change, say). */
    const move = () => {
      writeFileSync(cfg, readFileSync(cfg, "utf8").replace("repo: acme/knowledge", "repo: acme/elsewhere-entirely"));
      const later = new Date(Date.now() + 5_000);
      utimesSync(cfg, later, later);
    };
    return { gh, parts, service, move, after: (fn: (url: string) => void) => (after = fn) };
  }
  const WHY = ".knowledge/config.yaml now names acme/elsewhere-entirely in acme, not acme/knowledge in acme, which this server checks people against: restart it to serve the new one";

  it("serves no one, reads or writes, until the server restarts, rather than check people on one repo and write to another", async () => {
    const { gh, parts, service, move } = await pinned();
    expect((await service.read({ id: "rb-deploy-prod" })).id).toBe("rb-deploy-prod");
    move();
    await expect(service.draftPage({ type: "runbook", title: "Drain a node", owner_team: "platform", body: "# Drain\n", reason: "r" })).rejects.toThrow(new RepoChanged(WHY));
    await expect(service.read({ id: "rb-deploy-prod" })).rejects.toThrow(new RepoChanged(WHY));
    await expect(parts.personIdentity({ userId: 1001, login: "alice", tokenId: "tok" }).fresh()).rejects.toThrow(WHY);
    expect(gh.pulls).toEqual([]);
    expect(gh.violations).toEqual([]);
  });

  it("writes nothing when the config changes while a write reads the person's identity", async () => {
    const { gh, service, move, after } = await pinned();
    await service.read({ id: "rb-deploy-prod" });
    after((url) => {
      if (/\/collaborators\/alice\/permission$/.test(url)) move();
    });
    await expect(service.draftPage({ type: "runbook", title: "Drain a node", owner_team: "platform", body: "# Drain\n", reason: "r" })).rejects.toThrow(new RepoChanged(WHY));
    expect(gh.pulls).toEqual([]);
    expect(gh.violations).toEqual([]);
  });
});

/** The server's identity as `service run` builds it: from `gh`, built again after a 401. */
async function rotating(next: string) {
  /** Whether a guest is let in now, and whether that ends as soon as GitHub is asked anything. */
  const letIn = { now: true, ends: false };
  const acme = acmeOnGitHub();
  cleanups.push(acme.cleanup);
  const gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      old: { login: SERVER, teams: [], push: true, id: 9000 },
      [SERVER]: { login: SERVER, teams: [], push: true, id: 9000 },
      mallory: { login: "mallory", teams: [], push: true, id: 9001 },
      alice: { login: "alice", teams: ["platform"], push: true, id: 1001 },
    },
    acme.root,
  );
  const state = mkdtempSync(join(tmpdir(), "docsworth-team-serve-"));
  cleanups.push(() => rmSync(state, { recursive: true, force: true }));
  const log: string[] = [];
  const config = loadConfig(acme.root);
  const provider = (token: string) => new IdentityProvider(config, new GitHubClient(token, { fetch: (...args) => ((letIn.now &&= !letIn.ends), gh.fetch(...args)), sleep: async () => {} }));
  const server = new RebuildingIdentity(provider("old"), () => provider(next), undefined, { sameAccount: true });
  const who = await server.fresh();
  const repo = loadRepo(acme.root);
  const parts = teamRepo({ config, server, who, stateDir: state, loaded: () => [{ ...repo, config: { ...repo.config, policy: { ...repo.config.policy, guests: "internal" } } }, []], comments: NO_COMMENTS, guest: (id) => (letIn.now ? { id, name: "Sam Lee", repos: ["acme/knowledge"], since: "", by: "", until: "" } : null), log: (m) => log.push(m) });
  await parts.prove();
  return { root: acme.root, gh, server, parts, log, letIn };
}

describe("a server token GitHub stops accepting (R18)", () => {
  it("builds the server's identity again from gh, and reads the person's with the new token", async () => {
    const { gh, server, parts } = await rotating(SERVER);
    const alice = { userId: 1001, login: "alice", tokenId: "tok" };
    const writes = parts.teamWrites(alice); // a session open before the token changed
    delete gh.users.old; // revoked: GitHub answers 401 to it
    expect(await parts.team.access(alice)).toBe("write");
    expect(parts.personIdentity(alice).github).toBe(server.github);
    await expect(writes.canRead("acme/knowledge")).resolves.toBe(true);
  });

  it("refuses a token that is now another account's, and never acts as it, however often asked", async () => {
    const { gh, server, parts } = await rotating("mallory");
    const original = server.github;
    delete gh.users.old;
    await expect(parts.team.access({ userId: 1001, login: "alice" })).rejects.toThrow(
      "gh now gives a token for @mallory, not @docsbot, the account this repo started as: sign gh in as @docsbot again",
    );
    expect(server.github).toBe(original);
    // Again, and for another person: refused, and the server's client is still its own.
    await expect(parts.team.access({ userId: 1001, login: "alice" })).rejects.toThrow();
    await expect(parts.team.access({ userId: 1002, login: "bob" })).rejects.toThrow();
    expect(server.github).toBe(original);
  });
});

describe("a server token GitHub stops accepting, with only a guest there (R18)", () => {
  const SAM = { guest: { id: "0123456789abcdef", name: "Sam Lee" }, tokenId: "tok" };

  it("is replaced when they comment, since nothing of a guest's but a write asks GitHub anything", async () => {
    const { gh, server, parts } = await rotating(SERVER);
    const sam = parts.personIdentity(SAM);
    const old = server.github;
    delete gh.users.old;
    const asked = gh.requests.length;
    expect(await sam.get()).toMatchObject({ guest: SAM.guest, canWrite: false });
    expect(gh.requests.length).toBe(asked);
    expect(await sam.fresh()).toMatchObject({ guest: SAM.guest, canWrite: false });
    expect(server.github).not.toBe(old);
    expect(sam.github).toBe(server.github);
  });

  it("is replaced before their comment is written, which is then saved", async () => {
    const { root, gh, parts } = await rotating(SERVER);
    const config = join(root, ".knowledge/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\npolicy:\n  guests: internal\n`);
    const loader = new RepoLoader(root, { positions: true, now: () => NOW });
    const s = overHttp(new KnowledgeService(root, parts.personIdentity(SAM), () => NOW, loader, parts.teamWrites(SAM)));
    cleanups.push(() => s.close());
    delete gh.users.old;
    expect(await s.uiComment({ id: "rb-deploy-prod", action: "add", text: "Which cluster?" })).toMatchObject({ comment: expect.any(String) });
    expect(gh.file("pages/rb-deploy-prod.json", COMMENTS_BRANCH)).toContain("Which cluster?");
  });

  it("is waited for before they're asked about last: revoked meanwhile, they write nothing", async () => {
    const { parts, letIn } = await rotating(SERVER);
    letIn.ends = true;
    await expect(parts.personIdentity(SAM).get()).resolves.toMatchObject({ guest: SAM.guest });
    await expect(parts.personIdentity(SAM).fresh()).rejects.toThrow("Sam Lee has no access to this repository as a guest");
  });

  it("isn't replaced by another account's: they're told that nothing was saved and no more, and the log says why", async () => {
    const { gh, server, parts, log } = await rotating("mallory");
    const old = server.github;
    delete gh.users.old;
    await expect(parts.personIdentity(SAM).fresh()).rejects.toThrow("this server can't write to GitHub now, so nothing was saved; try again, or tell whoever invited you");
    expect(server.github).toBe(old);
    expect(log).toEqual([expect.stringMatching(/^a guest's comment wasn't written: .*gh now gives a token for @mallory, not @docsbot/)]);
  });
});

describe("the server's answers about people (R16)", () => {
  it("answers each person's access from the started repo, and none from a repo that hasn't started", async () => {
    const f = fixture();
    const p = f.parts();
    let start = true;
    const host = new ManagedRepo("alpha", {
      start: async () => {
        if (!start) throw new Error("not today");
        const sessions = new SessionTable({ root: f.root, identity: { get: async () => SERVER_WHO, fresh: async () => SERVER_WHO, github: null }, who: SERVER_WHO, audit: null, includeQueries: false, now: () => NOW, log: () => {} });
        return { sessions, who: SERVER_WHO, audit: null, team: p.team, stop: () => sessions.close() };
      },
    });
    cleanups.push(() => host.close());
    const people = new PeopleStore(f.state, { idleDays: 90 });
    const server = teamServer({ config: { origin: "https://docs.example.com", host: "docs.example.com", tokenIdleDays: 90, inviteHours: 24 }, people, hosts: [host] });
    expect(await server.access({ userId: 1001, login: "alice" }, "alpha")).toBe("write");
    expect(await server.access({ userId: 1005, login: "carol" }, "alpha")).toBeNull();
    expect(await server.access({ userId: 1001, login: "alice" }, "beta")).toBeNull();
    expect(await server.user("alice")).toEqual({ id: 1001, login: "alice" });

    start = false;
    const down = new ManagedRepo("gamma", { start: async () => Promise.reject(new Error("not today")) });
    cleanups.push(() => down.close());
    const none = teamServer({ config: { origin: "https://docs.example.com", host: "docs.example.com", tokenIdleDays: 90, inviteHours: 24 }, people, hosts: [down] });
    expect(await none.access({ userId: 1001, login: "alice" }, "gamma")).toBeNull();
    await expect(none.user("alice")).rejects.toThrow("no repository has started, so GitHub can't be asked who that is");
  });
});
