import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canSee } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { localFilePath, localIdentity, readLocalFile } from "../src/core/local-identity.js";
import { KnowledgeService } from "../src/core/service.js";
import { copyAcme, NOW } from "./helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

/** A throwaway home: XDG_CONFIG_HOME for local.yaml, and a git config of its own (no system one). */
function home(gitName?: string) {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-local-id-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const gitconfig = join(dir, "gitconfig");
  writeFileSync(gitconfig, gitName ? `[user]\n\tname = ${gitName}\n` : "");
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(dir, "config"), HOME: dir, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
  const write = (text: string) => {
    mkdirSync(join(dir, "config", "docsworth"), { recursive: true });
    writeFileSync(localFilePath(env), text);
  };
  return { dir, env, write };
}

function acme() {
  const copy = copyAcme();
  cleanups.push(copy.cleanup);
  return copy.root;
}

describe("the local file", () => {
  it("is found under XDG_CONFIG_HOME, else ~/.config", () => {
    expect(localFilePath({ XDG_CONFIG_HOME: "/x/config", HOME: "/h" })).toBe("/x/config/docsworth/local.yaml");
    expect(localFilePath({ HOME: "/h" })).toBe("/h/.config/docsworth/local.yaml");
  });

  it("is no name and no teams when it's missing or empty", () => {
    const h = home();
    expect(readLocalFile(h.env)).toEqual({ name: null, repos: [] });
    h.write("");
    expect(readLocalFile(h.env)).toEqual({ name: null, repos: [] });
  });

  it("reads a name, and each folder's teams, lowercased", () => {
    const h = home();
    h.write("name: Luke\nrepos:\n  - path: /srv/kb\n    teams: [Payments, platform]\n  - path: /srv/other\n");
    expect(readLocalFile(h.env)).toEqual({ name: "Luke", repos: [{ path: "/srv/kb", teams: ["payments", "platform"] }, { path: "/srv/other", teams: [] }] });
  });

  it.each([
    ["YAML that doesn't parse (a key given twice)", "name: Luke\nrepos: []\nname: Other\n", 3, /isn't valid YAML: Map keys must be unique/],
    ["an unknown key", "name: Luke\nteams: [payments]\n", 2, /unknown key "teams": only `name` and `repos`/],
    ["an unknown key in a repo", "repos:\n  - path: /kb\n    team: [payments]\n", 3, /unknown key "team" in `repos`/],
    ["a relative path", "repos:\n  - path: kb\n    teams: [payments]\n", 2, /`path` should be the folder's absolute path/],
    ["a team that isn't a slug", "repos:\n  - path: /kb\n    teams:\n      - payments\n      - '@acme/payments'\n", 5, /"@acme\/payments" isn't a team name/],
    ["a name of two lines", 'name: "Luke\\nX"\n', 1, /`name` should be one line/],
    ["a list at the top", "- path: /kb\n", 1, /should be a mapping/],
  ])("refuses %s, naming the file and the line", (_, text, line, why) => {
    const h = home();
    h.write(text);
    let err: Error | undefined;
    try {
      readLocalFile(h.env);
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message.startsWith(`${localFilePath(h.env)}, line ${line}: `)).toBe(true);
    expect(err?.message).toMatch(why);
  });
});

describe("the local identity", () => {
  it("has the teams the file gives the folder's real path, from every entry naming it, and can write", () => {
    const root = acme();
    const h = home();
    const link = join(h.dir, "kb-link");
    symlinkSync(root, link);
    h.write(`name: Luke\nrepos:\n  - path: ${link}\n    teams: [payments]\n  - path: ${root}/\n    teams: [security]\n  - path: /nowhere/at/all\n    teams: [platform]\n`);
    const who = localIdentity(root, h.env);
    expect(who).toEqual({ mode: "local", login: "Luke", teams: new Set(["payments", "security"]), repoAccess: true, canWrite: true });
    // Reached through the link, it's the same folder.
    expect(localIdentity(link, h.env).teams).toEqual(new Set(["payments", "security"]));
  });

  it("is named by git's user.name without a name in the file, else by the OS user", () => {
    const root = acme();
    expect(localIdentity(root, home("Gin Tonic").env).login).toBe("Gin Tonic");
    expect(localIdentity(root, home().env).login).toBe(userInfo().username);
  });

  it("has no teams for a folder the file doesn't name", () => {
    const root = acme();
    const h = home();
    h.write("repos:\n  - path: /somewhere/else\n    teams: [security]\n");
    expect(localIdentity(root, h.env).teams).toEqual(new Set());
  });

  it("grants nothing from a local.yaml inside the folder", () => {
    const root = acme();
    const h = home();
    // Where a folder someone sent could carry one: its own config dir, and the folder itself.
    for (const at of [".knowledge/local.yaml", "local.yaml", ".config/docsworth/local.yaml"]) {
      mkdirSync(join(root, at, ".."), { recursive: true });
      writeFileSync(join(root, at), `repos:\n  - path: ${root}\n    teams: [security]\n`);
    }
    expect(localIdentity(root, h.env).teams).toEqual(new Set());
  });
});

describe("IdentityProvider in local mode", () => {
  it("is the local person when built for the folder, and LOCAL_IDENTITY without one", async () => {
    const root = acme();
    const h = home();
    h.write(`name: Luke\nrepos:\n  - path: ${root}\n    teams: [security]\n`);
    const config = loadConfig(root);
    expect(config.github.repo).toBeUndefined();
    const who = await IdentityProvider.fromEnv(config, h.env, {}, root).get();
    expect(who).toMatchObject({ mode: "local", login: "Luke", canWrite: true });
    expect([...who.teams]).toEqual(["security"]);
    expect(await new IdentityProvider(config, null).get()).toBe(LOCAL_IDENTITY);
  });

  it("opens the file's team pages to reads, through canSee", async () => {
    const root = acme();
    const h = home();
    const hidden = async () => {
      const s = new KnowledgeService(root, IdentityProvider.fromEnv(loadConfig(root), h.env, {}, root), () => NOW);
      try {
        return await s.read({ id: "rb-rotate-db-creds" }).then(
          (r) => r.id,
          (e: { code?: string }) => e.code,
        );
      } finally {
        s.close();
      }
    };
    expect(await hidden()).toBe("not_found");
    h.write(`repos:\n  - path: ${root}\n    teams: [security]\n`);
    expect(await hidden()).toBe("rb-rotate-db-creds");
    expect(canSee({ acl: "security" }, localIdentity(root, h.env))).toBe(true);
  });

  it("reads the file again on fresh(), and keeps get()'s answer for the cache window", async () => {
    const root = acme();
    const h = home();
    h.write("name: Before\n");
    let t = 0;
    const provider = new IdentityProvider(loadConfig(root), null, () => t, undefined, undefined, { root, env: h.env });
    expect((await provider.get()).login).toBe("Before");
    h.write("name: After\n");
    t += 1000;
    expect((await provider.get()).login).toBe("Before");
    expect((await provider.fresh()).login).toBe("After");
    h.write("name: Later\n");
    t += 10 * 60 * 1000;
    expect((await provider.get()).login).toBe("Later");
  });

  it("refuses to start on a file that doesn't parse, naming it", async () => {
    const root = acme();
    const h = home();
    h.write("repos: [\n");
    await expect(IdentityProvider.fromEnv(loadConfig(root), h.env, {}, root).fresh()).rejects.toThrow(`${localFilePath(h.env)}, line `);
  });
});
