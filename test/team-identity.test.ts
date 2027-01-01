import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { IdentityError, NoAccess } from "../src/core/errors.js";
import { GitHubClient } from "../src/core/github.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService } from "../src/core/service.js";
import { namedTeams, PersonIdentity, TeamDirectory } from "../src/core/team/identity.js";
import type { OnGitHub } from "../src/core/team/people.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, fixedIdentity, NOW } from "./helpers.js";

// A person's identity in team mode (R15–R20), as the server's account reads it from GitHub:
// bound to their user id, their permission on the repo, and the named teams that list them, with
// the member lists read once for everyone. Every read expires identity_cache_seconds after GitHub
// gave it, and an identity with it; writes read past both caches.

const SERVER = "docsbot";
const TTL = 300_000;
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

function fixture() {
  const acme = acmeOnGitHub();
  cleanups.push(acme.cleanup);
  const gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      [SERVER]: { login: SERVER, teams: [], push: true },
      alice: { login: "alice", teams: ["platform"], push: true, id: 1001 },
      bob: { login: "bob", teams: ["platform"], push: false, id: 1002 },
      sam: { login: "sam", teams: ["security"], push: true, id: 1004 },
      carol: { login: "carol", teams: ["platform"], push: false, access: false, id: 1005 },
      mallory: { login: "mallory", teams: ["security"], push: true, id: 1006 },
    },
    acme.root,
  );
  let t = 0;
  const clock = () => t;
  // `after` runs once GitHub has answered and before the answer arrives: a slow answer, say.
  let after: ((url: string) => void | Promise<void>) | null = null;
  const fetch = async (url: string, init?: RequestInit) => {
    const r = await gh.fetch(url, init);
    await after?.(String(url));
    return r;
  };
  const server = new GitHubClient(SERVER, { fetch, sleep: async () => {} });
  const repo = loadRepo(acme.root);
  const directory = new TeamDirectory(() => server, "acme", TTL, clock);
  const person = (login: string): OnGitHub & { tokenId: string } => ({ userId: gh.userId(login), login, tokenId: `tok-${login}` });
  const identity = (login: string, named: () => Iterable<string> = () => namedTeams(repo)) =>
    new PersonIdentity({ person: person(login), gh: () => server, repo: "acme/knowledge", directory, named, ttlMs: TTL, clock });
  const service = (login: string) => new KnowledgeService(acme.root, identity(login), () => NOW);
  /** Member-list reads so far. */
  const listed = () => gh.requests.filter((q) => /\/teams\/[^/]+\/members$/.test(q.path)).length;
  return { gh, root: acme.root, repo, directory, identity, service, listed, at: (ms: number) => (t = ms), now: () => t, after: (fn: (url: string) => void | Promise<void>) => (after = fn) };
}

describe("a person's identity on a repo (R15–R17)", () => {
  it("gives writes to a writer, reads to a reader, and the named teams that list each", async () => {
    const f = fixture();
    expect(await f.identity("alice").get()).toEqual({ mode: "github", login: "alice", userId: 1001, teams: new Set(["platform"]), repoAccess: true, canWrite: true });
    expect(await f.identity("bob").get()).toEqual({ mode: "github", login: "bob", userId: 1002, teams: new Set(["platform"]), repoAccess: true, canWrite: false });
    f.gh.users.alice!.role = "maintain"; // GitHub's permission for a maintainer is write
    expect((await f.identity("alice").fresh()).canWrite).toBe(true);
    f.gh.users.alice!.permission = "admin";
    expect((await f.identity("alice").fresh()).canWrite).toBe(true);
  });

  it("tells the app a person by account id, which a login that changes hands doesn't carry over", async () => {
    const f = fixture();
    const personOf = async (id: Identity) => {
      const { login, person } = (await new KnowledgeService(f.root, fixedIdentity(id), () => NOW).uiCapabilities()) as { login: string; person?: number };
      return [login, person];
    };
    expect(await personOf(await f.identity("alice").get())).toEqual(["alice", 1001]);
    const mallory = f.identity("mallory");
    f.gh.users.alice!.login = "alice-was";
    f.gh.users.mallory!.login = "alice";
    expect(await personOf(await mallory.fresh())).toEqual(["alice", 1006]);
    // Where the server answers one person, there's no one to tell apart.
    expect(await personOf(LOCAL_IDENTITY)).toEqual([null, undefined]);
  });

  it("refuses a person GitHub gives no access, as forbidden, naming them and the repo", async () => {
    const f = fixture();
    const err = await f.identity("carol").get().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoAccess);
    expect((err as Error).message).toBe("@carol has no access to acme/knowledge");
    expect(await f.identity("carol").access()).toBeNull();
  });

  it("reads a 404 from the permission endpoint as no access, as GitHub gives it for a login it won't name", async () => {
    const f = fixture();
    f.gh.faults.push({ method: "GET", path: /\/collaborators\/alice\/permission$/, when: "before", status: 404 });
    await expect(f.identity("alice").get()).rejects.toThrow(new NoAccess("@alice has no access to acme/knowledge"));
  });

  it("follows a rename by the user id, and gives the old login's new holder none of it", async () => {
    const f = fixture();
    const alice = f.identity("alice");
    expect((await alice.get()).login).toBe("alice");
    // Alice renames; Mallory, on security, takes her old login.
    f.gh.users.alice!.login = "alice-new";
    f.gh.users.mallory!.login = "alice";
    const now = await alice.fresh();
    expect(now.login).toBe("alice-new");
    expect([...now.teams]).toEqual(["platform"]);
  });

  it("gives the next holder of a login none of its teams, even from lists read before the rename", async () => {
    const f = fixture();
    await f.identity("alice").get(); // platform's list, read with alice on it
    // Alice renames; Mallory, on security only, takes her old login.
    f.gh.users.alice!.login = "alice-new";
    f.gh.users.mallory!.login = "alice";
    expect([...(await f.identity("mallory").get()).teams]).toEqual(["security"]);
  });

  it("fails closed when the login changes hands between reading it and reading its access", async () => {
    const f = fixture();
    f.after((url) => {
      if (/\/user\/1001$/.test(url)) {
        f.gh.users.alice!.login = "alice-new";
        f.gh.users.mallory!.login = "alice";
      }
    });
    const err = await f.identity("alice").get().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdentityError);
    expect(err).not.toBeInstanceOf(NoAccess);
    expect((err as Error).message).toBe("@alice changed hands while its access was read; try again");
  });

  it("refuses a person whose account is gone", async () => {
    const f = fixture();
    const alice = f.identity("alice");
    await alice.get();
    delete f.gh.users.alice;
    await expect(alice.fresh()).rejects.toThrow(new NoAccess("@alice's GitHub account is gone, so it has no access to acme/knowledge"));
  });

  it("counts a team only for its listed members: a secret team the server can't list counts for no one, and is a warning", async () => {
    const f = fixture();
    f.gh.hiddenTeams.add("security");
    expect([...(await f.identity("sam").get()).teams]).toEqual([]);
    expect(f.directory.warnings(namedTeams(f.repo))).toEqual([
      "the server's account can't list @acme/security (a secret team it isn't on, or one that doesn't exist), so its pages are hidden from everyone",
    ]);
    const s = f.service("sam");
    await expect(s.read({ id: "pol-secrets" })).rejects.toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("counts a child team's members in its parent, as GitHub lists them", async () => {
    const f = fixture();
    f.gh.childTeams.set("security", ["incident"]);
    f.gh.users.bob!.teams = ["incident"];
    expect([...(await f.identity("bob").get()).teams]).toEqual(["security"]);
  });

  it("reads each named team's member list once for everyone in a window", async () => {
    const f = fixture();
    const named = namedTeams(f.repo);
    await f.identity("alice").get();
    expect(f.listed()).toBe(named.size);
    await f.identity("bob").get();
    await f.identity("sam").get();
    expect(f.listed()).toBe(named.size);
  });

  it("fails closed when GitHub doesn't answer for a member list", async () => {
    const f = fixture();
    // Every try, retries included.
    for (let i = 0; i < 10; i++) f.gh.faults.push({ method: "GET", path: /\/teams\/platform\/members$/, when: "before", status: 500 });
    const err = await f.identity("alice").get().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdentityError);
    expect(err).not.toBeInstanceOf(NoAccess);
    expect((err as Error).message).toBe("couldn't read @acme/platform's members from GitHub (500)");
  });
});

describe("one window, not two (R19)", () => {
  it("expires an identity when the oldest read it was built from does", async () => {
    const f = fixture();
    // Bob's identity reads every member list at t=0; Alice's, built at t=299 s, reuses them.
    await f.identity("bob").get();
    f.at(299_000);
    const alice = f.identity("alice");
    expect([...(await alice.get()).teams]).toEqual(["platform"]);
    // Alice leaves platform; GitHub's list would say so from now on.
    f.gh.users.alice!.teams = [];
    f.at(299_999);
    expect([...(await alice.get()).teams]).toEqual(["platform"]);
    f.at(300_000);
    expect([...(await alice.get()).teams]).toEqual([]);
  });

  it("never hands out an identity from a member list GitHub answered too slowly: it reads it again", async () => {
    const f = fixture();
    // Security's list says sam is a member, and takes the whole window to arrive; meanwhile sam leaves.
    let slow = true;
    f.after((url) => {
      if (slow && /\/teams\/security\/members(\?|$)/.test(url)) {
        slow = false;
        f.gh.users.sam!.teams = [];
        f.at(TTL + 1);
      }
    });
    expect([...(await f.identity("sam").get()).teams]).toEqual([]);
  });

  it("keeps a newer member list when a read begun before it finishes after it", async () => {
    const f = fixture();
    // Bob's read of platform's list (alice on it) is held; meanwhile alice leaves, and a write reads it fresh.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let hold = true;
    f.after(async (url) => {
      if (hold && /\/teams\/platform\/members(\?|$)/.test(url)) {
        hold = false;
        await held;
      }
    });
    const bob = f.identity("bob").get();
    await new Promise((r) => setTimeout(r, 20));
    f.gh.users.alice!.teams = [];
    f.at(1_000);
    expect([...(await f.identity("alice").fresh()).teams]).toEqual([]);
    release();
    await bob;
    f.at(2_000);
    expect([...(await f.identity("alice").get()).teams]).toEqual([]);
  });

  it("fails closed when even a fresh read takes longer than the window", async () => {
    const f = fixture();
    f.after((url) => {
      if (/\/members(\?|$)/.test(url)) f.at(f.now() + TTL + 1);
    });
    const err = await f.identity("alice").get().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdentityError);
    expect((err as Error).message).toBe("GitHub took longer than identity_cache_seconds to answer, so access can't be checked; try again");
  });

  it("keeps a read identity within its window, and reads a write's past it", async () => {
    const f = fixture();
    const alice = f.identity("alice");
    expect((await alice.get()).canWrite).toBe(true);
    f.gh.users.alice!.push = false;
    f.at(10_000);
    expect((await alice.get()).canWrite).toBe(true);
    expect((await alice.fresh()).canWrite).toBe(false);
  });

  it("checks a write against the member lists as they are now, inside the window", async () => {
    const f = fixture();
    const s = f.service("alice");
    await s.read({ id: "rb-scale-cluster" });
    f.gh.users.alice!.teams = [];
    f.at(1_000);
    await expect(s.verify({ id: "rb-scale-cluster" })).rejects.toThrow(expect.objectContaining({ code: "forbidden", message: "only members of @acme/platform can verify `rb-scale-cluster`" }));
  });

  it("refuses a write by a person removed between a read and the write", async () => {
    const f = fixture();
    const s = f.service("alice");
    await s.read({ id: "rb-deploy-prod" });
    f.gh.users.alice!.access = false;
    const write = s.proposeEdit({ id: "rb-deploy-prod", append: "x", reason: "r" });
    await expect(write).rejects.toThrow(new NoAccess("@alice has no access to acme/knowledge"));
    expect(f.gh.pulls).toEqual([]);
  });
});

describe("every tool refuses a person without access (R16)", () => {
  it.each([
    ["a read", "read", { id: "rb-deploy-prod" }],
    ["a listing", "list", {}],
    ["a search", "search", { query: "deploy" }],
    ["a write", "propose_edit", { id: "rb-deploy-prod", append: "x", reason: "r" }],
  ])("refuses %s as forbidden, naming the person and the repo", async (_, name, args) => {
    const f = fixture();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(f.service("carol")).connect(serverSide);
    const client = new Client({ name: "team-identity-test", version: "0" });
    await client.connect(clientSide);
    try {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toEqual({ error: { code: "forbidden", message: "@carol has no access to acme/knowledge" } });
    } finally {
      await client.close();
    }
  });

  it("refuses the web app's views too", async () => {
    const f = fixture();
    const s = f.service("carol");
    for (const call of [() => s.uiTree(), () => s.uiPage({ id: "rb-deploy-prod" })])
      await expect(call()).rejects.toThrow(new NoAccess("@carol has no access to acme/knowledge"));
  });
});
