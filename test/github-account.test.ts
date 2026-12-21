import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/core/config.js";
import { IdentityError, IdentityProvider, resolveToken } from "../src/core/identity.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, page } from "./helpers.js";

// Which GitHub account Docsworth acts as when `gh` holds several. Unpinned, it's gh's active
// account, which another tool can switch under every running session, so that each new server
// refuses to start. A pin names the account: DOCSWORTH_GITHUB_USER, else the knowledge repo's
// `git config docsworth.githubUser`.

let dir: string;
/** A PATH with the fake gh first, and git's config kept to this test's own. */
let env: Record<string, string>;
const ghLog = () => join(dir, "gh.log");
const ghCalls = () => (existsSync(ghLog()) ? readFileSync(ghLog(), "utf8").trim().split("\n") : []);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "docsworth-gh-"));
  mkdirSync(join(dir, "bin"));
  // gh holding two accounts, alice and bob; the active one is FAKE_GH_ACTIVE, else bob. A token
  // is its account's login, as FakeGitHub reads tokens.
  writeFileSync(
    join(dir, "bin/gh"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${ghLog()}"`,
      `[ "$1 $2" = "auth token" ] || { echo "unexpected: $*" >&2; exit 2; }`,
      `if [ "$3" = "--user" ]; then`,
      `  case "$4" in alice|bob) echo "$4"; exit 0;; esac`,
      `  echo "no oauth token found for github.com account $4" >&2; exit 1`,
      "fi",
      'echo "${FAKE_GH_ACTIVE:-bob}"',
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "bin/gh"), 0o755);
  env = { PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "gitconfig") };
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => rmSync(ghLog(), { force: true }));

/** A git repository whose config pins this account, or none. */
function repoPinning(login: string | null, root = mkdtempSync(join(dir, "kb-"))): string {
  expect(spawnSync("git", ["init", "-q", root], { env }).status).toBe(0);
  if (login) expect(spawnSync("git", ["-C", root, "config", "docsworth.githubUser", login], { env }).status).toBe(0);
  return root;
}

function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected it to throw");
}

const noTokenFor = (login: string, from: string) =>
  `this repo uses the GitHub account ${login} (${from}), but gh has no token for it (gh said: no oauth token found for github.com account ${login}): sign in to it with \`gh auth login\`, or set GITHUB_TOKEN to its token`;

describe("the token, and which account it's for", () => {
  it("unpinned, it's gh's active account's", () => {
    expect(resolveToken(env)).toBe("bob");
    expect(resolveToken({ ...env, FAKE_GH_ACTIVE: "alice" })).toBe("alice");
    expect(ghCalls()).toEqual(["auth token", "auth token"]);
  });

  it("DOCSWORTH_GITHUB_USER asks gh for that account's token, whichever is active", () => {
    expect(resolveToken({ ...env, DOCSWORTH_GITHUB_USER: "alice" })).toBe("alice");
    expect(ghCalls()).toEqual(["auth token --user alice"]);
  });

  it("so does the knowledge repo's git config, read in that repo", () => {
    expect(resolveToken(env, repoPinning("alice"))).toBe("alice");
    expect(resolveToken(env, repoPinning(null))).toBe("bob");
    expect(resolveToken(env)).toBe("bob");
    expect(ghCalls()).toEqual(["auth token --user alice", "auth token", "auth token"]);
  });

  it("a pin in the user's own git config holds for every repo, and the repo's own wins", () => {
    const user = { ...env, GIT_CONFIG_GLOBAL: join(dir, "gitconfig-user") };
    expect(spawnSync("git", ["config", "--global", "docsworth.githubUser", "alice"], { env: user }).status).toBe(0);
    expect(resolveToken(user, repoPinning(null))).toBe("alice");
    expect(resolveToken(user, repoPinning("bob"))).toBe("bob");
    expect(resolveToken(env, repoPinning(null))).toBe("bob"); // without it: the active account
    // With no repo yet (init, before it makes one), or none named: the user's config alone.
    expect(resolveToken(user, join(dir, "not-yet"))).toBe("alice");
    expect(resolveToken(user)).toBe("alice");
    expect(ghCalls()).toEqual(["auth token --user alice", "auth token --user bob", "auth token", "auth token --user alice", "auth token --user alice"]);
  });

  it("the environment's pin wins over the repo's", () => {
    expect(resolveToken({ ...env, DOCSWORTH_GITHUB_USER: "bob", FAKE_GH_ACTIVE: "alice" }, repoPinning("alice"))).toBe("bob");
  });

  it("a token in the environment is used as it is, and gh isn't asked", () => {
    expect(resolveToken({ ...env, GITHUB_TOKEN: "carol", DOCSWORTH_GITHUB_USER: "alice" })).toBe("carol");
    expect(ghCalls()).toEqual([]);
  });

  it("an account gh doesn't hold: refuses, naming it, where it was pinned and how to sign in", () => {
    const fromEnv = thrown(() => resolveToken({ ...env, DOCSWORTH_GITHUB_USER: "carol" }));
    expect(fromEnv).toBeInstanceOf(IdentityError);
    expect(fromEnv.message).toBe(noTokenFor("carol", "DOCSWORTH_GITHUB_USER"));
    const fromGit = thrown(() => resolveToken(env, repoPinning("carol")));
    expect(fromGit).toBeInstanceOf(IdentityError);
    expect(fromGit.message).toBe(noTokenFor("carol", "git config docsworth.githubUser"));
  });

  it.each(["--help", "a b", "-alice", "a/b"])("a pin that isn't a GitHub login (%j): refuses before running gh", (bad) => {
    const err = thrown(() => resolveToken({ ...env, DOCSWORTH_GITHUB_USER: bad }));
    expect(err).toBeInstanceOf(IdentityError);
    expect(err.message).toBe(`DOCSWORTH_GITHUB_USER is ${JSON.stringify(bad)}, which isn't a GitHub login`);
    expect(ghCalls()).toEqual([]);
  });

  it("an Enterprise Managed User's login, with its underscore, is one", () => {
    const err = thrown(() => resolveToken({ ...env, DOCSWORTH_GITHUB_USER: "alice_acme" }));
    expect(err.message).toBe(noTokenFor("alice_acme", "DOCSWORTH_GITHUB_USER"));
    expect(ghCalls()).toEqual(["auth token --user alice_acme"]);
  });

  it("git variables a parent set (a hook's GIT_DIR) don't send the lookup to another repo", () => {
    const other = repoPinning("bob");
    const hooked = { ...env, GIT_DIR: join(other, ".git"), GIT_COMMON_DIR: join(other, ".git"), FAKE_GH_ACTIVE: "bob" };
    expect(resolveToken(hooked, repoPinning("alice"))).toBe("alice");
    expect(resolveToken(hooked, repoPinning(null))).toBe("bob");
    expect(ghCalls()).toEqual(["auth token --user alice", "auth token"]);
  });

  it("a git config that can't be read: fails closed, rather than dropping the pin it may hold", () => {
    const root = repoPinning("alice");
    writeFileSync(join(root, ".git/config"), `${readFileSync(join(root, ".git/config"), "utf8")}[docsworth\n`);
    for (const e of [env, { ...env, GITHUB_TOKEN: "bob" }]) {
      const err = thrown(() => resolveToken(e, root));
      expect(err).toBeInstanceOf(IdentityError);
      expect(err.message).toMatch(new RegExp(`^couldn't read git config docsworth\\.githubUser in ${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: fatal: bad config line \\d+`));
    }
    expect(ghCalls()).toEqual([]);
    // No such directory yet (init, before it makes one): nothing to read, so no pin.
    expect(resolveToken(env, join(dir, "not-yet"))).toBe("bob");
  });

  it("with DOCSWORTH_NO_GH_CLI, a pin runs nothing either", () => {
    expect(resolveToken({ ...env, DOCSWORTH_NO_GH_CLI: "1", DOCSWORTH_GITHUB_USER: "alice" })).toBeNull();
    expect(ghCalls()).toEqual([]);
  });
});

describe("the identity a pinned repo resolves", () => {
  const cfg = ConfigSchema.parse({ github: { org: "acme", repo: "acme/knowledge" } });
  const fetch = () =>
    new FakeGitHub("acme/knowledge", "acme", {
      alice: { login: "alice", teams: ["platform"], push: true },
      bob: { login: "bob", teams: [], push: false },
      carol: { login: "carol", teams: [], push: false, access: false },
    }).fetch;
  const fresh = (e: Record<string, string>, root?: string) => IdentityProvider.fromEnv(cfg, e, { fetch: fetch() }, root).fresh();

  it("is the pinned account's", async () => {
    expect((await fresh(env, repoPinning("alice"))).login).toBe("alice");
    expect((await fresh(env, repoPinning(null))).login).toBe("bob");
  });

  it("a token in the environment for another account: fails closed, naming both", async () => {
    await expect(fresh({ ...env, GITHUB_TOKEN: "bob", DOCSWORTH_GITHUB_USER: "alice" })).rejects.toThrow(
      new IdentityError("this repo uses the GitHub account alice (DOCSWORTH_GITHUB_USER), but the token in GITHUB_TOKEN or GH_TOKEN is bob's: set it to alice's token, or unset it"),
    );
    // GitHub logins don't depend on case.
    expect((await fresh({ ...env, GITHUB_TOKEN: "alice", DOCSWORTH_GITHUB_USER: "Alice" })).login).toBe("alice");
  });

  it("no access through gh's active account: says whose it is, and how to pin another", async () => {
    const err = await fresh({ ...env, FAKE_GH_ACTIVE: "carol" }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(IdentityError);
    expect(err?.message).toBe(
      "no access to acme/knowledge with this token (GitHub said 404); it's carol's, gh's active account: to use another account for this repo, run `git config docsworth.githubUser <login>` in it",
    );
    // A token you set yourself gets no hint about gh.
    await expect(fresh({ ...env, GITHUB_TOKEN: "carol" })).rejects.toThrow(/^no access to acme\/knowledge with this token \(GitHub said 404\)$/);
  });
});

describe("commands that use a token without resolving an identity check its account against the pin, through the real CLI", () => {
  let root: string;
  let cleanup: () => void;
  let api: string;
  const gh = new FakeGitHub("acme/knowledge", "acme", {
    alice: { login: "alice", teams: ["platform"], push: true },
    bob: { login: "bob", teams: ["platform"], push: true },
  });
  beforeAll(async () => {
    ({ root, cleanup } = acmeOnGitHub());
    writeFileSync(join(root, "knowledge/sourced.md"), page({ id: "sourced", status: "draft", sources: [{ repo: "acme/infra", path: "a.md", commit: "a".repeat(40) }] }));
    api = await gh.listen();
  });
  afterAll(async () => {
    cleanup();
    await gh.close();
  });

  const cli = (args: string[], token: string) =>
    new Promise<string>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", ...args], {
        env: { ...process.env, ...env, GITHUB_TOKEN: token, GH_TOKEN: "", DOCSWORTH_GITHUB_USER: "alice", DOCSWORTH_GITHUB_API_URL: api, DOCSWORTH_NO_GH_CLI: "", DOCSWORTH_KNOWLEDGE_DIR: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", () => done(out));
    });
  const mismatch = "this repo uses the GitHub account alice (DOCSWORTH_GITHUB_USER), but the token in GITHUB_TOKEN or GH_TOKEN is bob's: set it to alice's token, or unset it";

  it.each([
    ["lint", () => ["lint", root]],
    ["stale", () => ["stale", root]],
    ["drafts", () => ["drafts", root]],
    ["verify", () => ["verify", join(root, "knowledge/sourced.md"), "--dir", root, "--dry-run"]],
    ["init", () => ["init", mkdtempSync(join(dir, "new-")), "--org", "acme", "--repo", "acme/knowledge"]],
  ])("%s", async (_, args) => {
    expect(await cli(args(), "bob")).toContain(mismatch);
    expect(await cli(args(), "alice")).not.toContain("this repo uses the GitHub account");
  }, 30_000);
});

describe("every command that reads a token honours the knowledge repo's pin, through the real CLI", () => {
  let root: string;
  let cleanup: () => void;
  beforeAll(() => {
    ({ root, cleanup } = acmeOnGitHub());
    writeFileSync(join(root, "knowledge/sourced.md"), page({ id: "sourced", status: "draft", sources: [{ repo: "acme/infra", path: "a.md", commit: "a".repeat(40) }] }));
    repoPinning("carol", root); // an account gh doesn't hold, so nothing reaches GitHub
  });
  afterAll(() => cleanup());

  const cli = (args: string[]) =>
    new Promise<{ status: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", ...args], {
        env: { ...process.env, ...env, XDG_STATE_HOME: join(dir, "state"), GITHUB_TOKEN: "", GH_TOKEN: "", DOCSWORTH_GITHUB_USER: "", DOCSWORTH_NO_GH_CLI: "", DOCSWORTH_KNOWLEDGE_DIR: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (status) => done({ status, out }));
    });

  it.each([
    ["mcp", () => ["mcp", root]],
    ["serve", () => ["serve", root, "--port", "0", "--no-open"]],
    ["lint", () => ["lint", root]],
    ["stale", () => ["stale", root]],
    ["drafts", () => ["drafts", root]],
    ["verify", () => ["verify", join(root, "knowledge/sourced.md"), "--dir", root, "--dry-run"]],
    ["session-context", () => ["session-context", root]],
  ])("%s", async (_, args) => {
    const r = await cli(args());
    expect(r.out).toContain(noTokenFor("carol", "git config docsworth.githubUser"));
    expect(ghCalls()).toEqual(["auth token --user carol"]);
  }, 30_000);
});
