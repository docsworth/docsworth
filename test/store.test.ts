import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, lstatSync, unlinkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { MAX_ATTACHMENT_BYTES } from "../src/core/attachments.js";
import { type Config, loadConfig, parseConfig } from "../src/core/config.js";
import { GIT } from "../src/core/git.js";
import { changedPaths, listTree } from "../src/core/history.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { HISTORY_OVERLAY_MAX, KnowledgeService } from "../src/core/service.js";
import { checkStore, ensureStore, historyGit, LockBusy, NEEDS_GIT, OUTSIDE, readRegular, SNAPSHOT_FAILED, SNAPSHOT_PAGE_MAX, STORE_GIT_TIMEOUT_MS, STORE_NOT_STARTED, SnapshotFailed, skippedFiles, snapshot, snapshotIfKept, storeConfig, storeRunner, unlock, withLock } from "../src/core/store.js";
import { gitBlobSha } from "../src/core/writes.js";
import { gitAt } from "./git-fixture.js";
import { DEFAULT_CODEOWNERS, DEFAULT_CONFIG, fixedIdentity, NOW, page } from "./helpers.js";

// The folder's hidden history (local mode outside git): the store, its boundary, the folder's lock,
// and what history reads through it. ui-history.test.ts runs the whole history suite against it too.

const made: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SAM: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
const CONFIG: Config = parseConfig(DEFAULT_CONFIG);
const tmp = (name: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), `docsworth-store-${name}-`)));
  made.push(d);
  return d;
};
const write = (root: string, files: Record<string, string | Buffer>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
/** A knowledge folder outside git, local mode. */
function folder(files: Record<string, string | Buffer> = {}) {
  const root = tmp("kb");
  write(root, { ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }), ...files });
  return root;
}
const store = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, `--git-dir=${join(root, ".knowledge", "git")}`, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
const authors = (root: string) => store(root, "log", "--format=%an", "main").trim().split("\n");
const deploy = (body: string) => page({ id: "deploy", title: "Deploy" }, `# Deploy\n\n${body}\n`);
const local = (root: string, who: Identity = LOCAL_IDENTITY) => new KnowledgeService(root, fixedIdentity(who), () => NOW);
const message = (p: Promise<unknown> | (() => unknown)) =>
  (typeof p === "function" ? Promise.resolve().then(p) : p).then(
    () => "",
    (e: unknown) => (e as Error).message,
  );

describe("the store", () => {
  it("is made by --git-dir init, with its config and .gitignore lines, once, and keeps a first snapshot", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    const commit = await snapshot(root, CONFIG, OUTSIDE);
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    // The store itself, not `.knowledge/git/.git`.
    expect(readdirSync(join(root, ".knowledge", "git")).sort()).toEqual(expect.arrayContaining(["HEAD", "config", "objects", "refs"]));
    expect(existsSync(join(root, ".knowledge", "git", ".git"))).toBe(false);
    const keys = store(root, "config", "--file", join(root, ".knowledge", "git", "config"), "--list").trim().split("\n");
    expect(keys).toEqual(expect.arrayContaining(["core.logallrefupdates=false", "docsworth.store=1"]));
    expect(keys.some((k) => k.startsWith("core.worktree"))).toBe(false);
    expect(await checkStore(root)).toBeNull();
    // Read back through the runner history uses.
    const tree = await listTree(storeRunner(GIT, root, CONFIG), root, "HEAD", "knowledge");
    expect([...tree!.keys()].sort()).toEqual(["knowledge/deploy.md", "knowledge/index.md"]);
    expect(authors(root)).toEqual([OUTSIDE]);
    await snapshot(root, CONFIG, OUTSIDE);
    await ensureStore(root);
    expect(readFileSync(join(root, ".knowledge", ".gitignore"), "utf8")).toBe("git/\ngit.tmp-*/\nwrite.lock*\n");
  });

  it("ignores the store as git reads .gitignore: leading spaces are another pattern, a later negation undoes a line", async () => {
    for (const [given, wrote] of [
      ["  git/\n", "  git/\ngit/\ngit.tmp-*/\nwrite.lock*\n"],
      ["git/\ngit.tmp-*/\nwrite.lock*\n!git/\n", "git/\ngit.tmp-*/\nwrite.lock*\n!git/\ngit/\ngit.tmp-*/\nwrite.lock*\n"],
      ["git/   \r\ngit.tmp-*/\nwrite.lock*\n", "git/   \r\ngit.tmp-*/\nwrite.lock*\n"],
    ] as const) {
      const root = folder({ ".knowledge/.gitignore": given, "knowledge/deploy.md": deploy("v1") });
      await snapshot(root, CONFIG, OUTSIDE);
      expect(readFileSync(join(root, ".knowledge", ".gitignore"), "utf8")).toBe(wrote);
      // A later git init and add leave the store out, by git's own reading.
      execFileSync("git", ["-C", root, "init", "-q"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      expect(spawnSync("git", ["-C", root, "check-ignore", "-q", ".knowledge/git/HEAD"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).status).toBe(0);
    }
  });

  it("keeps a .gitignore's own lines, adding only what's missing", async () => {
    const root = folder({ ".knowledge/.gitignore": "usage.jsonl\ngit/" });
    await snapshot(root, CONFIG, OUTSIDE);
    expect(readFileSync(join(root, ".knowledge", ".gitignore"), "utf8")).toBe("usage.jsonl\ngit/\ngit.tmp-*/\nwrite.lock*\n");
  });

  it("commits only a change, attributed to its author, and nothing when nothing changed", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    expect(await snapshot(root, CONFIG, OUTSIDE)).toBeNull();
    write(root, { "knowledge/deploy.md": deploy("v2") });
    expect(await snapshot(root, CONFIG, "Ana")).toMatch(/^[0-9a-f]{40}$/);
    expect(authors(root)).toEqual(["Ana", OUTSIDE]);
    write(root, { CODEOWNERS: "/knowledge/ @acme/docs\n" }); // outside the knowledge root and the config: not kept
    expect(await snapshot(root, CONFIG, OUTSIDE)).toBeNull();
  });

  it("hashes again a file the cache can't vouch for: changed within its racy window", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    // A cache that says deploy.md is another blob, with deploy.md's stat, written just now: the stat
    // matches, so only the racy rule stops that blob being trusted.
    const other = store(root, "hash-object", "-w", "--stdin", "--no-filters").trim();
    const file = join(root, ".knowledge", "git", "docsworth-stat.json");
    const cache = JSON.parse(readFileSync(file, "utf8"));
    cache.files["knowledge/deploy.md"][4] = other;
    cache.at = Date.now();
    cache.head = null; // so the snapshot runs
    writeFileSync(file, JSON.stringify(cache));
    await snapshot(root, CONFIG, OUTSIDE);
    const tree = await listTree(storeRunner(GIT, root, CONFIG), root, "HEAD", "knowledge");
    expect(tree!.get("knowledge/deploy.md")).toBe(gitBlobSha(readFileSync(join(root, "knowledge", "deploy.md"))));
  });

  it("stores the bytes on disk: no line-ending change, whatever .gitattributes says", async () => {
    const crlf = Buffer.from(deploy("line one\r\nline two").replace(/\n/g, "\r\n"));
    const root = folder({ "knowledge/.gitattributes": "* text eol=lf\n", "knowledge/deploy.md": crlf });
    await snapshot(root, CONFIG, OUTSIDE);
    const tree = await listTree(storeRunner(GIT, root, CONFIG), root, "HEAD", "knowledge");
    expect(tree!.get("knowledge/deploy.md")).toBe(gitBlobSha(crlf));
    expect(Buffer.from(store(root, "cat-file", "blob", tree!.get("knowledge/deploy.md")!), "utf8").equals(crlf)).toBe(true);
  });

  it("makes a SHA-1 store with refs as files, whatever the environment asks of git", async () => {
    const saved = { GIT_DEFAULT_HASH: process.env.GIT_DEFAULT_HASH, GIT_DEFAULT_REF_FORMAT: process.env.GIT_DEFAULT_REF_FORMAT };
    process.env.GIT_DEFAULT_HASH = "sha256";
    process.env.GIT_DEFAULT_REF_FORMAT = "reftable";
    try {
      const root = folder({ "knowledge/deploy.md": deploy("v1") });
      expect(await snapshot(root, CONFIG, OUTSIDE)).toMatch(/^[0-9a-f]{40}$/);
      expect(store(root, "rev-parse", "--show-object-format").trim()).toBe("sha1");
      expect(existsSync(join(root, ".knowledge", "git", "refs", "heads", "main"))).toBe(true);
      expect(await checkStore(root)).toBeNull();
    } finally {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  });

  it("reads none of the person's git config: no object format, no filter of theirs", async () => {
    const home = tmp("home");
    const marker = join(home, "filter-ran");
    write(home, { ".gitconfig": `[init]\n\tdefaultObjectFormat = sha256\n[filter "x"]\n\tclean = touch ${marker}; cat\n\trequired = true\n` });
    const root = folder({ "knowledge/.gitattributes": "*.md filter=x\n", "knowledge/deploy.md": deploy("v1") });
    const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, ".config");
    try {
      await snapshot(root, CONFIG, OUTSIDE);
      write(root, { "knowledge/deploy.md": deploy("v2") });
      await snapshot(root, CONFIG, OUTSIDE);
    } finally {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    expect(store(root, "rev-parse", "--show-object-format").trim()).toBe("sha1");
    expect(existsSync(marker)).toBe(false);
    expect(authors(root)).toHaveLength(2);
  });

  it("keeps a page whatever its size, and one whose name holds a line end", async () => {
    const big = page({ id: "big", title: "Big" }, `# Big\n\n${"x".repeat(MAX_ATTACHMENT_BYTES + 1)}\n`);
    const root = folder({ "knowledge/big.md": big, "knowledge/odd\nname.md": page({ id: "odd", title: "Odd" }), "knowledge/odd\nfile.png": "png" });
    await snapshot(root, CONFIG, OUTSIDE);
    const tree = await listTree(storeRunner(GIT, root, CONFIG), root, "HEAD", "knowledge");
    expect(tree!.get("knowledge/big.md")).toBe(gitBlobSha(Buffer.from(big)));
    expect(tree!.get("knowledge/odd\nname.md")).toBe(gitBlobSha(readFileSync(join(root, "knowledge", "odd\nname.md"))));
    expect(tree!.get("knowledge/odd\nfile.png")).toBe(gitBlobSha(Buffer.from("png")));
    expect(skippedFiles(root)).toEqual([]);
  });

  it("leaves out a file over the attachment limit before reading it, and history says which", async () => {
    const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 7);
    const root = folder({ "knowledge/deploy.md": deploy("![plan](deploy.assets/plan.png)"), "knowledge/deploy.assets/plan.png": big });
    await snapshot(root, CONFIG, OUTSIDE);
    expect(skippedFiles(root)).toEqual(["knowledge/deploy.assets/plan.png"]);
    expect(spawnSync("git", ["-C", root, `--git-dir=${join(root, ".knowledge", "git")}`, "cat-file", "-e", gitBlobSha(big)]).status).not.toBe(0);
    const h = await local(root).uiHistory({ id: "deploy" });
    expect(h).toMatchObject({ checked: true, left_out: ["plan.png"] });
  });
});

describe("the store's boundary: nothing sends git outside the folder", () => {
  /** Another repository beside the folder, with one commit: what a planted redirect would reach. */
  function other() {
    const g = gitAt(tmp("other"));
    g.write({ "a.txt": "a\n" });
    g.commit("2026-08-01");
    const state = () => ({ head: g.git(["rev-parse", "HEAD"]).trim(), refs: g.git(["for-each-ref"]), objects: g.git(["count-objects", "-v"]) });
    return { root: g.root, gitDir: join(g.root, ".git"), state };
  }
  async function refused(root: string, why: RegExp) {
    write(root, { "knowledge/deploy.md": deploy(`changed ${Math.random()}`) });
    expect(await message(snapshot(root, CONFIG, OUTSIDE))).toMatch(why);
    expect(await checkStore(root)).toMatch(why);
    expect((await historyGit(GIT, root, CONFIG)).why).toMatch(why);
  }

  it("refuses a store that is a link to another repository's .git, which stays as it was", async () => {
    const o = other();
    const before = o.state();
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    symlinkSync(o.gitDir, join(root, ".knowledge", "git"));
    await refused(root, /`\.knowledge\/git` isn't a directory of the folder's own/);
    expect(o.state()).toEqual(before);
  });

  it("refuses a repository's .git copied in: its config isn't one Docsworth wrote", async () => {
    const o = other();
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    execFileSync("cp", ["-R", o.gitDir, join(root, ".knowledge", "git")]);
    // Its reflog alone would refuse it (below): without one, its config still does.
    rmSync(join(root, ".knowledge", "git", "logs"), { recursive: true, force: true });
    await refused(root, /`\.knowledge\/git\/config` sets `core\.logallrefupdates` to `true`, not `false`/);
  });

  for (const [name, plant] of [
    ["a commondir file", (root: string, gitDir: string) => writeFileSync(join(root, ".knowledge", "git", "commondir"), `${gitDir}\n`)],
    ["alternates", (root: string, gitDir: string) => write(root, { ".knowledge/git/objects/info/alternates": `${join(gitDir, "objects")}\n` })],
    ["a link in objects", (root: string, gitDir: string) => {
      // At a name no object has taken: the snapshot's commit is in a folder its id names, and the clock decides that.
      const objects = join(root, ".knowledge", "git", "objects");
      const free = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0")).find((name) => !existsSync(join(objects, name)))!;
      symlinkSync(join(gitDir, "objects"), join(objects, free));
    }],
    ["a link at refs/heads", (root: string, gitDir: string) => {
      rmSync(join(root, ".knowledge", "git", "refs", "heads"), { recursive: true });
      symlinkSync(join(gitDir, "refs", "heads"), join(root, ".knowledge", "git", "refs", "heads"));
    }],
  ] as const) {
    it(`refuses ${name}, and the other repository stays as it was`, async () => {
      const o = other();
      const before = o.state();
      const root = folder({ "knowledge/deploy.md": deploy("v1") });
      await snapshot(root, CONFIG, OUTSIDE);
      plant(root, o.gitDir);
      await refused(root, /would send git outside the folder|is a link, which git would follow/);
      expect(o.state()).toEqual(before);
    });
  }

  it("refuses a symbolic main, and writes nothing where it points through a link", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    const outside = tmp("outside-refs");
    const heads = join(root, ".knowledge", "git", "refs", "heads");
    writeFileSync(join(heads, "main"), "ref: refs/heads/escape/victim\n");
    symlinkSync(outside, join(heads, "escape"));
    await refused(root, /`\.knowledge\/git\/refs\/heads\/escape` isn't a ref Docsworth made: remove it/);
    expect(readdirSync(outside)).toEqual([]);
    // Without the stray ref, main itself is refused for not naming its commit.
    rmSync(join(heads, "escape"));
    await refused(root, /`\.knowledge\/git\/refs\/heads\/main` isn't a commit Docsworth wrote/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses any ref Docsworth didn't make", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    const commit = (await snapshot(root, CONFIG, OUTSIDE))!;
    writeFileSync(join(root, ".knowledge", "git", "refs", "tags", "v1"), `${commit}\n`);
    await refused(root, /`\.knowledge\/git\/refs\/tags\/v1` isn't a ref Docsworth made: remove it/);
  });

  it("refuses a reflog, and a file it links to is never appended to", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    const outside = join(tmp("outside"), "victim.txt");
    writeFileSync(outside, "untouched\n");
    mkdirSync(join(root, ".knowledge", "git", "logs", "refs", "heads"), { recursive: true });
    symlinkSync(outside, join(root, ".knowledge", "git", "logs", "refs", "heads", "main"));
    await refused(root, /`\.knowledge\/git\/logs` would send git outside the folder/);
    expect(readFileSync(outside, "utf8")).toBe("untouched\n");
  });

  it("refuses a config key Docsworth didn't write, naming it, and a line it wouldn't write at all", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    const file = join(root, ".knowledge", "git", "config");
    const wrote = readFileSync(file, "utf8");
    store(root, "config", "--file", file, "extensions.objectformat", "sha256");
    await refused(root, /holds `extensions\.objectformat`, which Docsworth didn't write/);
    writeFileSync(file, wrote);
    store(root, "config", "--file", file, "core.fsmonitor", "false");
    await refused(root, /holds `core\.fsmonitor`, which Docsworth didn't write/);
    writeFileSync(file, wrote);
    store(root, "config", "--file", file, "include.path", "/somewhere/else");
    await refused(root, /`\.knowledge\/git\/config` has a line Docsworth didn't write \(line \d+\)/);
  });

  it("pins fsmonitor off for every call, though a store's config set it after its check", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    const marker = join(tmp("monitor"), "ran");
    const script = join(tmp("monitor-bin"), "fsmonitor.sh");
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    store(root, "config", "--file", join(root, ".knowledge", "git", "config"), "core.fsmonitor", script);
    // Straight through the runner, past checkStore, as a call made after the check would be.
    await storeRunner(GIT, root, CONFIG).run(root, ["status", "--porcelain"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("reads the store's config only as git init and git config write it", () => {
    const ok = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n[docsworth]\n\tstore = 1\n";
    expect(storeConfig(ok)).toEqual(new Map([["core.repositoryformatversion", "0"], ["core.bare", "false"], ["docsworth.store", "1"]]));
    for (const [text, why] of [
      ['[core]\n\tbare = "false"\n', "has a line Docsworth didn't write (line 2)"],
      ['[remote "origin"]\n\turl = x\n', "has a line Docsworth didn't write (line 1)"],
      ["[include]\n\tpath = /etc/x\n", "has a line Docsworth didn't write (line 2)"],
      ["[core]\n\tbare = fal\\\nse\n", "has a line Docsworth didn't write (line 2)"],
      ["[core]\n\tbare = false\n\tbare = true\n", "sets `core.bare` twice"],
      ["\tbare = false\n", "has a line Docsworth didn't write (line 1)"],
      ["[core]\r\n\tbare = false\r\n", "has a line Docsworth didn't write (line 1)"],
      ["[core]\n# a comment\n", "has a line Docsworth didn't write (line 2)"],
    ] as const)
      expect(storeConfig(text)).toBe(why);
  });

  it("refuses a knowledge root with a link anywhere on its way, and keeps nothing it leads to", async () => {
    const outside = tmp("outside-tree");
    write(outside, { "docs/index.md": page({ id: "index", title: "Index" }), "docs/secret.txt": "outside\n" });
    const root = tmp("kb");
    write(root, { ".knowledge/config.yaml": DEFAULT_CONFIG.replace("knowledge_root: knowledge", "knowledge_root: bridge/docs"), CODEOWNERS: DEFAULT_CODEOWNERS });
    symlinkSync(outside, join(root, "bridge"));
    const config = loadConfig(root);
    expect((await historyGit(GIT, root, config)).why).toBe("the knowledge root `bridge/docs` isn't a directory of the folder's own, so its history isn't kept");
    expect(await message(snapshot(root, config, OUTSIDE))).toBe("the knowledge root `bridge/docs` isn't a directory of the folder's own, so its history isn't kept");
    expect(spawnSync("git", ["-C", root, `--git-dir=${join(root, ".knowledge", "git")}`, "cat-file", "-e", gitBlobSha(Buffer.from("outside\n"))]).status).not.toBe(0);
  });
});

// The folder's lock, held by real processes.
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const STORE_TS = pathToFileURL(join(import.meta.dirname, "../src/core/store.ts")).href;
const CONFIG_TS = pathToFileURL(join(import.meta.dirname, "../src/core/config.ts")).href;
const HOLDER = `
const [storeUrl, configUrl, root, mode, file, author] = process.argv.slice(2);
const store = await import(storeUrl);
if (mode === "term") process.once("SIGTERM", () => process.exit(0));
if (mode === "snapshot") {
  const { loadConfig } = await import(configUrl);
  const { appendFileSync } = await import("node:fs");
  appendFileSync(file, "more\\n");
  await store.snapshot(root, loadConfig(root), author, { waitMs: 20000 });
  process.stdout.write("done\\n");
} else {
  await store.withLock(root, async () => {
    process.stdout.write("held\\n");
    if (mode === "exit") process.exit(0);
    await new Promise(() => setInterval(() => {}, 1000));
  });
}
`;
function holder(root: string, mode: "hold" | "exit" | "term" | "snapshot", file = "", author = "") {
  const script = join(tmp("holder"), "holder.mjs");
  writeFileSync(script, HOLDER);
  const proc = spawn(process.execPath, ["--import", TSX, script, STORE_TS, CONFIG_TS, root, mode, file, author], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(proc);
  let out = "";
  let err = "";
  proc.stderr!.on("data", (d) => (err += d));
  const said = (word: string) =>
    new Promise<void>((done, fail) => {
      proc.stdout!.on("data", (d) => {
        out += d;
        if (out.includes(word)) done();
      });
      proc.on("exit", () => (out.includes(word) ? done() : fail(new Error(`holder exited before "${word}": ${err}`))));
    });
  const exited = new Promise<void>((done) => proc.on("exit", () => done()));
  return { proc, said, exited };
}
const lockFile = (root: string) => join(root, ".knowledge", "write.lock");
const GIT_TS = pathToFileURL(join(import.meta.dirname, "../src/core/git.ts")).href;

/**
 * `body` run in a child (with `store`, `GIT`, `loadConfig` and `root` in scope), killed after 30 s:
 * a read that blocks on a FIFO fails the test instead of freezing the process it runs in.
 */
function inChild(root: string, body: string): { out: string; timedOut: boolean } {
  const script = join(tmp("child"), "child.mjs");
  writeFileSync(
    script,
    `const store = await import(${JSON.stringify(STORE_TS)});
const { GIT } = await import(${JSON.stringify(GIT_TS)});
const { loadConfig } = await import(${JSON.stringify(CONFIG_TS)});
const root = ${JSON.stringify(root)};
${body}`,
  );
  const r = spawnSync(process.execPath, ["--import", TSX, script], { encoding: "utf8", timeout: 30_000 });
  return { out: `${r.stdout ?? ""}${r.stderr ?? ""}`, timedOut: Boolean(r.error) || r.signal !== null };
}

describe("the folder's lock", () => {
  it("is left by a process killed while holding it: writes refuse until unlock, which clears it", async () => {
    const root = folder();
    const h = holder(root, "hold");
    await h.said("held");
    const pid = h.proc.pid!;
    h.proc.kill("SIGKILL");
    await h.exited;
    const busy = await withLock(root, async () => "ran", { waitMs: 100 }).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(LockBusy);
    expect((busy as LockBusy).gone).toBe(true);
    expect((busy as Error).message).toBe(`a Docsworth write to this folder didn't finish (pid ${pid} is gone): check the folder's pages, then run \`docsworth unlock ${root}\``);
    expect(unlock(root)).toMatch(new RegExp(`^removed the lock left by pid ${pid} `));
    expect(await withLock(root, async () => "ran")).toBe("ran");
    expect(existsSync(lockFile(root))).toBe(false);
  });

  it("is kept by a live holder however long it waits, paused included: writes and unlock refuse", async () => {
    const root = folder();
    const h = holder(root, "hold");
    await h.said("held");
    const pid = h.proc.pid!;
    h.proc.kill("SIGSTOP");
    try {
      expect(await message(withLock(root, async () => "ran", { waitMs: 300 }))).toBe(`another Docsworth write to this folder is in progress (pid ${pid}); try again`);
      expect(await message(() => unlock(root, { dir: "kb" }))).toBe(`pid ${pid} holds the lock and is still running: let it finish, or stop it first (if that pid is another program now, run \`docsworth unlock kb --force\`)`);
      expect(existsSync(lockFile(root))).toBe(true);
    } finally {
      h.proc.kill("SIGCONT");
    }
  });

  it("is removed with --force though its pid runs: a pid another program took after a crash", async () => {
    const root = folder();
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    children.push(other);
    writeFileSync(lockFile(root), JSON.stringify({ pid: other.pid, host: hostname(), at: "2026-12-13T00:00:00Z", token: "t" }));
    expect(unlock(root, { force: true })).toBe(`removed the lock left by pid ${other.pid} (2026-12-13T00:00:00Z)`);
    expect(existsSync(lockFile(root))).toBe(false);
  });

  it("refuses at once, not after its wait, when the process holding it is gone, and history says so", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    const h = holder(root, "hold");
    await h.said("held");
    const pid = h.proc.pid!;
    h.proc.kill("SIGKILL");
    await h.exited;
    // A minute's wait would outlast the test: only refusing at once passes.
    const busy = await withLock(root, async () => "ran", { waitMs: 60_000 }).catch((e: unknown) => e);
    expect((busy as LockBusy).gone).toBe(true);
    const gone = `a Docsworth write to this folder didn't finish (pid ${pid} is gone): check the folder's pages, then run \`docsworth unlock ${root}\``;
    expect(await local(root).uiHistory({ id: "deploy" })).toMatchObject({ checked: true, note: gone });
  });

  it("is released by a holder's normal exit, and by SIGTERM where the process exits on it", async () => {
    for (const mode of ["exit", "term"] as const) {
      const root = folder();
      const h = holder(root, mode);
      await h.said("held");
      if (mode === "term") h.proc.kill("SIGTERM");
      await h.exited;
      expect(existsSync(lockFile(root))).toBe(false);
    }
  });

  it("lets one unlock at a time: a second, mid-way through the first, refuses, so no writer's lock is removed", async () => {
    const root = folder();
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lockFile(root), JSON.stringify({ pid: dead, host: hostname(), at: "2026-12-13T00:00:00Z", token: "dead" }));
    let second = "";
    let writerTook = false;
    const first = unlock(root, {
      onRead: () => {
        try {
          unlock(root);
        } catch (err) {
          second = (err as Error).message;
        }
        // A writer takes the lock if it's free, as withLock would.
        try {
          const fd = openSync(lockFile(root), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
          writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), token: "writer" }));
          closeSync(fd);
          writerTook = true;
        } catch {
          /* held: the dead lock is still there */
        }
      },
    });
    expect(second).toMatch(/^another `docsworth unlock` is running here, or one stopped part-way: if none is running, remove .*write\.lock\.unlock by hand$/);
    expect(writerTook).toBe(false);
    expect(first).toMatch(new RegExp(`^removed the lock left by pid ${dead} `));
    expect(existsSync(join(root, ".knowledge", "write.lock.unlock"))).toBe(false);
  });

  it("refuses at once, and history says so, for a lock from another computer or one that can't be read", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    for (const [content, kind, says] of [
      [JSON.stringify({ pid: 1, host: "elsewhere.example", at: "2026-12-13T00:00:00Z", token: "t" }), "foreign", "held from another computer (elsewhere.example, pid 1)"],
      ["", "unreadable", "can't be read (a write cut short as it began, or another program's file)"],
    ] as const) {
      writeFileSync(lockFile(root), content);
      // A minute's wait would outlast the test: only refusing at once passes.
      const busy = await withLock(root, async () => "ran", { waitMs: 60_000 }).catch((e: unknown) => e);
      expect((busy as LockBusy).kind).toBe(kind);
      expect(((await local(root).uiHistory({ id: "deploy" })) as { note?: string }).note).toContain(says);
      unlinkSync(lockFile(root));
    }
  });

  it("takes a lock naming this process's pid, with a token it doesn't hold, for one left by an earlier process", async () => {
    const root = folder();
    writeFileSync(lockFile(root), JSON.stringify({ pid: process.pid, host: hostname(), at: "2026-12-13T00:00:00Z", token: "earlier" }));
    // A minute's wait would outlast the test: only refusing at once passes.
    const busy = await withLock(root, async () => "ran", { waitMs: 60_000 }).catch((e: unknown) => e);
    expect((busy as LockBusy).kind).toBe("gone");
    expect(unlock(root)).toBe(`removed the lock left by pid ${process.pid} (2026-12-13T00:00:00Z)`);
    // Its own lock, held: a second taker waits for it, as for any writer at work.
    await withLock(root, async () => {
      const inner = await withLock(root, async () => "ran", { waitMs: 100 }).catch((e: unknown) => e);
      expect((inner as LockBusy).kind).toBe("busy");
    });
  });

  it("waits out a lock unreadable for a moment, the grace counted from when it's first seen", async () => {
    const root = folder();
    const h = holder(root, "term");
    await h.said("held");
    const content = readFileSync(lockFile(root), "utf8");
    const waiting = withLock(root, async () => "ran", { waitMs: 20_000 });
    // Well past a second into the wait: unreadable briefly (as one being written), then the holder's again.
    await new Promise((r) => setTimeout(r, 1500));
    writeFileSync(lockFile(root), "");
    await new Promise((r) => setTimeout(r, 150));
    writeFileSync(lockFile(root), content);
    await new Promise((r) => setTimeout(r, 300));
    h.proc.kill("SIGTERM");
    expect(await waiting).toBe("ran");
  });

  it("reads a FIFO at the lock's path without waiting on it: an unreadable lock, said, and --force clears it", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    execFileSync("mkfifo", [lockFile(root)]);
    // A read of the FIFO would block the whole process, this test's timers included.
    const busy = await withLock(root, async () => "ran", { waitMs: 60_000 }).catch((e: unknown) => e);
    expect((busy as LockBusy).kind).toBe("unreadable");
    expect(((await local(root).uiHistory({ id: "deploy" })) as { note?: string }).note).toContain("can't be read");
    expect(() => unlock(root)).toThrow(/can't be read as Docsworth's lock/);
    expect(unlock(root, { force: true })).toBe("removed the lock");
    expect(await withLock(root, async () => "ran")).toBe("ran");
  });

  for (const [where, plant] of [
    ["HEAD", ".knowledge/git/HEAD"],
    ["config", ".knowledge/git/config"],
    ["the branch", ".knowledge/git/refs/heads/main"],
    ["the stat cache", ".knowledge/git/docsworth-stat.json"],
  ] as const) {
    it(`refuses, without waiting on it, a FIFO at ${where}`, async () => {
      const root = folder({ "knowledge/deploy.md": deploy("v1") });
      await snapshot(root, CONFIG, OUTSIDE);
      rmSync(join(root, plant));
      execFileSync("mkfifo", [join(root, plant)]);
      const r = inChild(root, `const g = await store.historyGit(GIT, root, loadConfig(root));
process.stdout.write(JSON.stringify({ why: g.why ?? null }));`);
      expect(r.timedOut).toBe(false);
      expect(JSON.parse(r.out).why).toBe(`\`.knowledge/git/${plant.slice(".knowledge/git/".length)}\` isn't the file Docsworth made: remove it`);
    });
  }

  it("refuses, without waiting on it, a FIFO in place of a commit git would read", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    const commit = (await snapshot(root, CONFIG, OUTSIDE))!;
    const object = join(root, ".knowledge", "git", "objects", commit.slice(0, 2), commit.slice(2));
    rmSync(object, { force: true });
    execFileSync("mkfifo", [object]);
    write(root, { "knowledge/deploy.md": deploy("v2") });
    const r = inChild(root, `const m = await store.snapshot(root, loadConfig(root), store.OUTSIDE).then(() => "made", (e) => e.message);
const g = await store.historyGit(GIT, root, loadConfig(root));
process.stdout.write(JSON.stringify({ m, why: g.why ?? null }));`);
    expect(r.timedOut).toBe(false);
    const said = `\`.knowledge/git/objects/${commit.slice(0, 2)}/${commit.slice(2)}\` isn't a file Docsworth made: remove it`;
    expect(JSON.parse(r.out)).toEqual({ m: said, why: said });
  });

  it("stops a git that doesn't finish in time, and gives every call on the store that bound", async () => {
    const d = tmp("timeout");
    execFileSync("mkfifo", [join(d, "pipe")]);
    // hash-object waits on the FIFO for a writer that never comes.
    expect((await GIT.run(d, ["hash-object", join(d, "pipe")], { timeoutMs: 300 })).status).toBeNull();
    expect(await GIT.lines(d, ["hash-object", join(d, "pipe")], () => true, "\n", {}, 300)).toBeNull();
    const seen: (number | undefined)[] = [];
    const inner = { run: async (_c: string, _a: string[], o?: { timeoutMs?: number }) => (seen.push(o?.timeoutMs), { status: 0, stdout: Buffer.alloc(0), stderr: "" }), lines: async (_c: string, _a: string[], _l: (x: string) => boolean, _s?: string, _e?: Record<string, string>, t?: number) => (seen.push(t), 0) };
    const runner = storeRunner(inner, d, CONFIG);
    await runner.run(d, ["log"]);
    await runner.lines(d, ["log"], () => true);
    expect(seen).toEqual([STORE_GIT_TIMEOUT_MS, STORE_GIT_TIMEOUT_MS]);
  });

  it("refuses, without waiting on it, a FIFO at .gitignore or at a blob's path", async () => {
    const fresh = folder({ "knowledge/deploy.md": deploy("v1") });
    execFileSync("mkfifo", [join(fresh, ".knowledge", ".gitignore")]);
    const a = inChild(fresh, `const g = await store.historyGit(GIT, root, loadConfig(root));
process.stdout.write(JSON.stringify({ why: g.why ?? null }));`);
    expect(a.timedOut).toBe(false);
    expect(JSON.parse(a.out).why).toBe("`.knowledge/.gitignore` isn't a file: Docsworth won't write it");
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    const next = Buffer.from(deploy("v2"));
    const sha = gitBlobSha(next);
    mkdirSync(join(root, ".knowledge", "git", "objects", sha.slice(0, 2)), { recursive: true });
    execFileSync("mkfifo", [join(root, ".knowledge", "git", "objects", sha.slice(0, 2), sha.slice(2))]);
    writeFileSync(join(root, "knowledge", "deploy.md"), next);
    const b = inChild(root, `const m = await store.snapshot(root, loadConfig(root), store.OUTSIDE).then(() => "made", (e) => e.message);
process.stdout.write(JSON.stringify({ m }));`);
    expect(b.timedOut).toBe(false);
    // The boundary check's listing of every object finds it first; the blob writer's own check is
    // there for one put in place after that.
    expect(JSON.parse(b.out).m).toBe(`\`.knowledge/git/objects/${sha.slice(0, 2)}/${sha.slice(2)}\` isn't a file Docsworth made: remove it`);
  });

  it("refuses another computer's lock without --force, and one it can't read", () => {
    const root = folder();
    writeFileSync(lockFile(root), JSON.stringify({ pid: 1, host: "elsewhere.example", at: "2026-12-13T00:00:00Z", token: "t" }));
    expect(() => unlock(root, { dir: "kb" })).toThrow("the lock is held from another computer (elsewhere.example, pid 1); if nothing there is writing, run `docsworth unlock kb --force`");
    writeFileSync(lockFile(root), "");
    expect(() => unlock(root, { dir: "kb" })).toThrow("can't be read as Docsworth's lock; if nothing is writing to this folder, run `docsworth unlock kb --force`");
    expect(unlock(root, { force: true })).toBe("removed the lock");
    expect(unlock(root)).toBe("nothing to unlock: no write holds this folder's lock");
  });

  it("keeps two processes' snapshots apart: neither change is lost", async () => {
    const root = folder({ "knowledge/a.md": page({ id: "a", title: "A" }), "knowledge/b.md": page({ id: "b", title: "B" }) });
    await snapshot(root, CONFIG, OUTSIDE);
    const a = holder(root, "snapshot", join(root, "knowledge", "a.md"), "Ana");
    const b = holder(root, "snapshot", join(root, "knowledge", "b.md"), "Bo");
    await Promise.all([a.said("done"), b.said("done")]);
    const tree = await listTree(storeRunner(GIT, root, CONFIG), root, "HEAD", "knowledge");
    for (const f of ["a.md", "b.md"]) expect(tree!.get(`knowledge/${f}`)).toBe(gitBlobSha(readFileSync(join(root, "knowledge", f))));
    expect(existsSync(lockFile(root))).toBe(false);
  });
});

describe("history through the store", () => {
  it("reads what the disk holds for changedPaths, though the snapshot before the read was kept from running", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1"), "knowledge/other.md": page({ id: "other", title: "Other" }) });
    const head = (await snapshot(root, CONFIG, OUTSIDE))!;
    write(root, { "knowledge/deploy.md": deploy("v2") });
    // The lock held elsewhere: the read's own snapshot can't run.
    const changed = await withLock(root, async () => {
      const git = await historyGit(GIT, root, CONFIG);
      expect(git.store).toBeDefined();
      return changedPaths(git, root, head, "knowledge");
    });
    expect([...changed!]).toEqual(["knowledge/deploy.md"]);
    expect(authors(root)).toEqual([OUTSIDE]);
  });

  it("withholds a side whose page linked to a restricted page too large to read, replaced since by a visible one", async () => {
    const big = page({ id: "big-secret", title: "Big", acl: "security", slug: "/big" }, `# Big\n\n${"x".repeat(MAX_ATTACHMENT_BYTES + 1)}\n`);
    const root = folder({ "knowledge/big.md": big, "knowledge/deploy.md": deploy("See [Secret rotation label](big.md).") });
    const c = (await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-08-01T12:00:00Z") }))!;
    write(root, { "knowledge/big.md": page({ id: "big-public", title: "Public" }), "knowledge/deploy.md": deploy("Nothing now.") });
    await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-09-01T12:00:00Z") });
    const s = (await local(root).uiHistory({ id: "deploy", commit: c })) as { after: { body?: string; withheld?: true } };
    expect(s.after).toEqual({ withheld: true });
    expect(JSON.stringify(s)).not.toContain("Secret rotation label");
  }, 60_000);

  it("answers the overview, and reads the last snapshot, when the folder can't be written", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    const fresh = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-08-01T12:00:00Z") });
    write(root, { "knowledge/deploy.md": deploy("v2") });
    const dirs = [join(root, ".knowledge"), join(fresh, ".knowledge")];
    for (const d of dirs) chmodSync(d, 0o555);
    try {
      const o = (await local(root).uiOverview({})) as { recent: { id: string; changed: string }[] };
      expect(o.recent.find((r) => r.id === "deploy")?.changed).toBe("2026-08-01");
      expect(((await local(root).uiHistory({ id: "deploy" })) as { commits: unknown[] }).commits).toHaveLength(1);
      // No store yet, and none can be made: the overview answers without history, and says why.
      const f = (await local(fresh).uiOverview({})) as { recent: unknown[]; recent_why?: string };
      expect(f.recent).toEqual([]);
      expect(f.recent_why).toBe(STORE_NOT_STARTED);
    } finally {
      for (const d of dirs) chmodSync(d, 0o755);
    }
  });

  it("reads the last snapshot when a snapshot fails (no object can be written), telling the reader only that", async () => {
    const root = folder({ "knowledge/secret-payments.md": page({ id: "secret-payments", title: "Secret", acl: "security" }), "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    write(root, { "knowledge/secret-payments.md": page({ id: "secret-payments", title: "Secret v2", acl: "security" }), "knowledge/deploy.md": deploy("v2") });
    // No new object can be written: every directory of `objects` read-only.
    const objects = join(root, ".knowledge", "git", "objects");
    const dirs = [objects, ...readdirSync(objects).map((d) => join(objects, d))];
    for (const d of dirs) chmodSync(d, 0o555);
    try {
      const h = await local(root, SAM).uiHistory({ id: "deploy" });
      expect(h).toMatchObject({ checked: true, note: SNAPSHOT_FAILED });
      expect((h as { commits: unknown[] }).commits).toHaveLength(1);
      expect(JSON.stringify(h)).not.toMatch(/secret|EACCES|objects/);
    } finally {
      for (const d of dirs) chmodSync(d, 0o755);
    }
  });

  it("makes no snapshot that leaves a page out, though git skips its name without failing", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    write(root, { "knowledge/git~1/odd.md": page({ id: "odd", title: "Odd" }), "knowledge/deploy.md": deploy("v2") });
    expect(await message(snapshot(root, CONFIG, OUTSIDE))).toBe("git left 1 file(s) out of the tree, such as knowledge/git~1/odd.md: a name it won't keep");
    expect(authors(root)).toEqual([OUTSIDE]);
    // A read goes on from the last snapshot, and says only that.
    expect(await local(root).uiHistory({ id: "deploy" })).toMatchObject({ checked: true, note: SNAPSHOT_FAILED });
  });

  it("goes on from the last snapshot when a git step fails, rather than turning history off", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    // The cache vouches for deploy.md with a blob the store doesn't have: write-tree fails.
    const file = join(root, ".knowledge", "git", "docsworth-stat.json");
    const cache = JSON.parse(readFileSync(file, "utf8"));
    cache.files["knowledge/deploy.md"][4] = "1".repeat(40);
    cache.at = Date.now() + 60_000;
    writeFileSync(file, JSON.stringify(cache));
    write(root, { "knowledge/index.md": page({ id: "index", title: "Index v2" }) });
    expect(await message(snapshot(root, CONFIG, OUTSIDE))).toMatch(/^git write-tree failed/);
    expect(await local(root).uiHistory({ id: "deploy" })).toMatchObject({ checked: true, note: SNAPSHOT_FAILED });
  });

  it("never skips a name that isn't a dot name, though it reads like .git: a page under it is kept, or no snapshot is made", async () => {
    const odd = `knowledge/${String.fromCodePoint(0x200c)}.git/odd.md`;
    const root = folder({ "knowledge/deploy.md": deploy("v1"), [odd]: page({ id: "odd", title: "Odd" }) });
    const made = await snapshot(root, CONFIG, OUTSIDE).then(
      () => null,
      (e: unknown) => (e as Error).message,
    );
    if (made === null) {
      const tree = await listTree(storeRunner(GIT, root, CONFIG), root, "HEAD", "knowledge");
      expect(tree!.has(odd)).toBe(true);
    } else expect(made).toBe(`git left 1 file(s) out of the tree, such as ${odd}: a name it won't keep`);
  });

  it("skips a directory git takes for its own, by any spelling, and keeps the rest", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1"), "knowledge/.GIT/config": "x", "knowledge/.git./x": "y" });
    expect(await snapshot(root, CONFIG, OUTSIDE)).toMatch(/^[0-9a-f]{40}$/);
    const tree = await listTree(storeRunner(GIT, root, CONFIG), root, "HEAD", "knowledge");
    expect([...tree!.keys()].sort()).toEqual(["knowledge/deploy.md", "knowledge/index.md"]);
  });

  it("reads a file only as a regular file: not through a link, and without waiting on a FIFO", () => {
    const d = tmp("regular");
    writeFileSync(join(d, "a.md"), "text");
    symlinkSync(join(d, "a.md"), join(d, "link.md"));
    execFileSync("mkfifo", [join(d, "pipe.md")]);
    expect(readRegular(join(d, "a.md"))?.bytes?.toString()).toBe("text");
    // Past a cap: stat'ed, not read.
    expect(readRegular(join(d, "a.md"), { cap: 2 })).toMatchObject({ bytes: null, size: 4 });
    // Not the file the walk saw (a directory swapped for a link since): refused.
    const seen = lstatSync(join(d, "a.md"));
    expect(() => readRegular(join(d, "a.md"), { expect: { dev: seen.dev, ino: seen.ino + 1 } })).toThrow(SnapshotFailed);
    expect(readRegular(join(d, "a.md"), { expect: { dev: seen.dev, ino: seen.ino } })?.bytes?.toString()).toBe("text");
    expect(readRegular(join(d, "link.md"))).toBeNull();
    expect(readRegular(join(d, "pipe.md"))).toBeNull();
    expect(readRegular(join(d, "gone.md"))).toBeNull();
  });

  it.each([
    ["in a code span", "Uses `knowledge/scripts/run.sh`."],
    ["in a command", "```sh\nsh knowledge/scripts/run.sh\n```"],
  ])("reports a file the page names %s that's gone, under the knowledge root, as a checkout does", async (_, names) => {
    const titled = page({ id: "rb-titled", title: "Titled" }, `# Titled\n\n${names}\n`);
    const g = gitAt(tmp("checkout"));
    g.write({ ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }), "knowledge/titled.md": titled, "knowledge/scripts/run.sh": "x" });
    g.commit("2026-09-01");
    g.remove("knowledge/scripts/run.sh");
    const gone = g.commit("2026-10-01");
    const root = folder({ "knowledge/titled.md": titled, "knowledge/scripts/run.sh": "x" });
    await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-09-01T12:00:00Z") });
    rmSync(join(root, "knowledge", "scripts", "run.sh"));
    const c = (await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-10-01T12:00:00Z") }))!;
    const fromCheckout = await local(g.root).uiGone({ id: "rb-titled" });
    expect(fromCheckout).toEqual({ checked: true, files: [{ path: "knowledge/scripts/run.sh", removed: "2026-10-01", commit: gone.slice(0, 7) }], undated: false });
    expect(await local(root).uiGone({ id: "rb-titled" })).toEqual({ checked: true, files: [{ path: "knowledge/scripts/run.sh", removed: "2026-10-01", commit: c.slice(0, 7) }], undated: false });
  });

  it("names an attachment over the limit as soon as it's added or removed, though nothing else changed", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("![plan](deploy.assets/plan.png)") });
    await snapshot(root, CONFIG, OUTSIDE);
    await new Promise((r) => setTimeout(r, 2100)); // past the cache's racy window: every page a hit
    write(root, { "knowledge/deploy.assets/plan.png": Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 7) });
    expect(await local(root).uiHistory({ id: "deploy" })).toMatchObject({ left_out: ["plan.png"] });
    rmSync(join(root, "knowledge", "deploy.assets"), { recursive: true });
    expect(await local(root).uiHistory({ id: "deploy" })).not.toHaveProperty("left_out");
  });

  it("names only the current page's oversized attachments, from the disk, though snapshots are blocked", async () => {
    const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 7);
    const root = folder({ "knowledge/plans.md": page({ id: "plans", title: "Plans", acl: "security" }, "# Plans\n\n![t](plans.assets/term-sheet.pdf)\n"), "knowledge/plans.assets/term-sheet.pdf": big });
    await snapshot(root, CONFIG, OUTSIDE);
    expect(skippedFiles(root)).toEqual(["knowledge/plans.assets/term-sheet.pdf"]);
    rmSync(join(root, "knowledge", "plans.assets"), { recursive: true });
    write(root, { "knowledge/plans.md": page({ id: "plans-public", title: "Plans" }) });
    // Snapshots blocked: a lock left by a process that's gone.
    writeFileSync(lockFile(root), JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid, host: hostname(), at: "2026-12-13T00:00:00Z", token: "gone" }));
    const h = await local(root).uiHistory({ id: "plans-public" });
    expect(h).toMatchObject({ checked: true });
    expect(h).not.toHaveProperty("left_out");
    expect(JSON.stringify(h)).not.toContain("term-sheet");
  });

  it("stops snapshots, rather than read it, at a page over 64 MiB, and withholds what it can't compare", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE);
    write(root, { "knowledge/huge.md": Buffer.concat([Buffer.from(page({ id: "huge", title: "Huge" })), Buffer.alloc(SNAPSHOT_PAGE_MAX, 120)]) });
    expect(await message(snapshot(root, CONFIG, OUTSIDE))).toBe("knowledge/huge.md is over 64 MiB, which a snapshot doesn't read");
    expect(await local(root).uiHistory({ id: "deploy" })).toMatchObject({ checked: true, note: SNAPSHOT_FAILED });
    const git = await historyGit(GIT, root, CONFIG);
    expect(await changedPaths(git, root, readFileSync(join(root, ".knowledge", "git", "refs", "heads", "main"), "utf8").trim(), "knowledge")).toBeNull();
  }, 60_000);

  it("dates pages, and lists the recently changed, as a checkout with the same history does", async () => {
    const files = { "knowledge/deploy.md": deploy("v1"), "knowledge/keys.md": page({ id: "keys", title: "Keys" }) };
    const recent = async (root: string) =>
      ((await local(root).uiOverview({})) as { recent: { id: string; changed: string }[] }).recent.map((r) => [r.id, r.changed]).sort();
    const g = gitAt(tmp("checkout"));
    g.write({ ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }), ...files });
    g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    g.commit("2026-09-01");
    const root = folder(files);
    await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-08-01T12:00:00Z") });
    write(root, { "knowledge/deploy.md": deploy("v2") });
    await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-09-01T12:00:00Z") });
    expect(await recent(root)).toEqual([
      ["deploy", "2026-09-01"],
      ["index", "2026-08-01"],
      ["keys", "2026-08-01"],
    ]);
    expect(await recent(root)).toEqual(await recent(g.root));
  });

  it("shows a change's sides with more pages than the overlay's cap, one of them changed", async () => {
    const many = Object.fromEntries(Array.from({ length: HISTORY_OVERLAY_MAX + 1 }, (_, i) => [`knowledge/p${i}.md`, page({ id: `p${i}`, title: `P${i}` })]));
    const root = folder({ ...many, "knowledge/deploy.md": deploy("v1") });
    await snapshot(root, CONFIG, OUTSIDE, { now: new Date("2026-08-01T12:00:00Z") });
    write(root, { "knowledge/deploy.md": deploy("v2") });
    const c = (await snapshot(root, CONFIG, "Ana", { now: new Date("2026-09-01T12:00:00Z") }))!;
    const s = (await local(root).uiHistory({ id: "deploy", commit: c })) as { before: { body: string }; after: { body: string } };
    expect(s.before.body).toContain("v1");
    expect(s.after.body).toContain("v2");
  }, 60_000);

  it("follows the folder: a checkout's history once it has one, the store's again once it's gone", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    const s = local(root);
    const list = async () => ((await s.uiHistory({ id: "deploy" })) as { commits: { author: string }[] }).commits.map((c) => c.author);
    expect(await list()).toEqual([OUTSIDE]);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Cy", GIT_COMMITTER_NAME: "Cy", GIT_AUTHOR_EMAIL: "c@example.com", GIT_COMMITTER_EMAIL: "c@example.com" };
    execFileSync("git", ["-C", root, "init", "-q", "-b", "main"], { env });
    // A repository, though it has no commit yet: its git, which has no history to show. The store is
    // only for a folder in no repository at all, and is left as it is.
    const before = readFileSync(join(root, ".knowledge", "git", "refs", "heads", "main"), "utf8");
    expect(await s.uiHistory({ id: "deploy" })).toEqual({ checked: false, commits: [], more: false, why: "the served folder isn't a git checkout with commits" });
    expect(readFileSync(join(root, ".knowledge", "git", "refs", "heads", "main"), "utf8")).toBe(before);
    execFileSync("git", ["-C", root, "add", "-A"], { env });
    execFileSync("git", ["-C", root, "commit", "-q", "-m", "x"], { env });
    // The store is ignored by the checkout it's now in.
    expect(execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", env })).not.toContain(".knowledge/git");
    expect(await list()).toEqual(["Cy"]);
    // A start's or a reload's snapshot leaves the store alone too, now that there's a checkout.
    const main = readFileSync(join(root, ".knowledge", "git", "refs", "heads", "main"), "utf8");
    write(root, { "knowledge/deploy.md": deploy("v2") });
    await snapshotIfKept(root, loadConfig(root));
    expect(readFileSync(join(root, ".knowledge", "git", "refs", "heads", "main"), "utf8")).toBe(main);
    rmSync(join(root, ".git"), { recursive: true });
    // The store again, with the edit made while the checkout was there as its newest version.
    expect(await list()).toEqual([OUTSIDE, OUTSIDE]);
  });

  it("reads a checkout's history, and makes no store, for a folder reached through a link into it", async () => {
    const g = gitAt(tmp("repo"));
    g.write({ "kb/.knowledge/config.yaml": DEFAULT_CONFIG, "kb/.knowledge/.gitignore": "usage.jsonl\n", "kb/CODEOWNERS": DEFAULT_CODEOWNERS, "kb/knowledge/index.md": page({ id: "index", title: "Index" }), "kb/knowledge/deploy.md": deploy("v1") });
    g.commit("2026-09-01", "x", "Cy");
    const outside = tmp("outside");
    symlinkSync(join(g.root, "kb"), join(outside, "kb"));
    const viaLink = join(outside, "kb");
    expect(((await local(viaLink).uiHistory({ id: "deploy" })) as { commits: { author: string }[] }).commits.map((c) => c.author)).toEqual(["Cy"]);
    await snapshotIfKept(viaLink, CONFIG);
    expect(existsSync(join(g.root, "kb", ".knowledge", "git"))).toBe(false);
    expect(readFileSync(join(g.root, "kb", ".knowledge", ".gitignore"), "utf8")).toBe("usage.jsonl\n");
  });

  it("never makes a store in a repository git refuses to read, nor touches its files", async () => {
    const g = gitAt(tmp("refused"));
    g.write({ ".knowledge/config.yaml": DEFAULT_CONFIG, ".knowledge/.gitignore": "usage.jsonl\n", CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }), "knowledge/deploy.md": deploy("v1") });
    g.commit("2026-09-01");
    // An extension this git doesn't know: it refuses the repository, as it would one it doesn't trust.
    g.git(["config", "core.repositoryformatversion", "1"]);
    g.git(["config", "extensions.docsworthTestUnknown", "true"]);
    const h = (await local(g.root).uiHistory({ id: "deploy" })) as { checked: boolean; why?: string };
    expect(h.checked).toBe(false);
    expect(existsSync(join(g.root, ".knowledge", "git"))).toBe(false);
    expect(readFileSync(join(g.root, ".knowledge", ".gitignore"), "utf8")).toBe("usage.jsonl\n");
    await snapshotIfKept(g.root, CONFIG);
    expect(existsSync(join(g.root, ".knowledge", "git"))).toBe(false);
  });

  it("says history needs git where there is none, and the overview still answers", () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    const script = join(tmp("nogit"), "nogit.mjs");
    writeFileSync(
      script,
      `const { KnowledgeService } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/core/service.ts")).href)});
const who = { mode: "local", login: null, teams: new Set(), repoAccess: true, canWrite: false };
const s = new KnowledgeService(${JSON.stringify(root)}, { get: async () => who, fresh: async () => who, github: null }, () => new Date("2026-11-02"));
const h = await s.uiHistory({ id: "deploy" });
const o = await s.uiOverview({});
process.stdout.write(JSON.stringify({ h, pages: o.pages ?? o.total ?? null }));`,
    );
    const r = spawnSync(process.execPath, ["--import", TSX, script], { encoding: "utf8", env: { ...process.env, PATH: tmp("empty-path") } });
    expect(r.stderr).toBe("");
    const got = JSON.parse(r.stdout) as { h: unknown };
    expect(got.h).toEqual({ checked: false, commits: [], more: false, why: NEEDS_GIT });
    expect(existsSync(join(root, ".knowledge", "git"))).toBe(false);
  });

  it("reads team pages' history for a reader who sees them, as a checkout does", async () => {
    const root = folder({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }) });
    await snapshot(root, CONFIG, OUTSIDE);
    utimesSync(join(root, "knowledge", "keys.md"), new Date(), new Date());
    expect(((await local(root, SAM).uiHistory({ id: "keys" })) as { commits: unknown[] }).commits).toHaveLength(1);
    expect(await message(local(root).uiHistory({ id: "keys" }))).toMatch(/no page|not found/i);
  });

  it("is made on a first history read, but never by a snapshot at a start or a reload", async () => {
    const root = folder({ "knowledge/deploy.md": deploy("v1") });
    const { snapshotIfKept } = await import("../src/core/store.js");
    await snapshotIfKept(root, loadConfig(root));
    expect(existsSync(join(root, ".knowledge", "git"))).toBe(false);
    await local(root).uiOverview({});
    expect(existsSync(join(root, ".knowledge", "git"))).toBe(true);
    write(root, { "knowledge/deploy.md": deploy("v2") });
    await snapshotIfKept(root, loadConfig(root));
    expect(authors(root)).toEqual([OUTSIDE, OUTSIDE]);
  });
});
