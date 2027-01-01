import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { goneNamed } from "../src/core/freshness.js";
import { GIT, type GitRunner } from "../src/core/git.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { GONE_SHOWN, KnowledgeService } from "../src/core/service.js";
import { type Rng, rng } from "./acl-oracle.js";
import { gitAt, gitIn } from "./git-fixture.js";
import { fixedIdentity, NOW, page } from "./helpers.js";

// What an agent's `read` says of files the page names that its repository no longer has: which, word for word, and nothing at
// all where there's none, where git can't say, or where the reader isn't shown the words that name one. And that looking never
// makes a read fail or wait long. Then what `docsworth verify` and `docsworth alerts` print of the same.

const NOTE =
  "This page names files that are no longer in its repository (`names_gone`, with the day each was removed), so a step that uses one will fail. Tell the user before they reach it.";
const CITE = "You may still cite the page.";
const PATH = "knowledge/flush.md";
const BODY = "# Flush the queue\n\n```sh\nsh scripts/flush_queue.sh\n```\n";
const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n";
const OWNERS = "/knowledge/ @acme/platform\n/knowledge/security/ @acme/security\n";
const SECURITY: Identity = { ...LOCAL_IDENTITY, login: "sam", teams: new Set(["security"]) };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A knowledge repository in git, its first commit `files`. `body`: the page's, in a repository whose script went on 20 October. */
function repoOf(files: Record<string, string>, config = CONFIG) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-gone-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const g = gitAt(root);
  g.write({ ".knowledge/config.yaml": config, CODEOWNERS: OWNERS, ...files });
  g.commit("2026-09-01");
  return g;
}
function flush(body = BODY, fm: Record<string, unknown> = {}, scripts = ["scripts/flush_queue.sh"]) {
  const g = repoOf({ [PATH]: page({ id: "flush", ...fm }, body), "scripts/other.sh": "o", ...Object.fromEntries(scripts.map((s) => [s, s])) });
  g.remove(...scripts);
  g.commit("2026-10-20");
  return g;
}

function service(root: string, who: Identity = LOCAL_IDENTITY, git?: GitRunner) {
  const s = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  cleanups.push(() => s.close());
  s.goneWait = 60_000; // a loaded machine's git: a test of the wait sets its own
  if (git) (s as unknown as { git: GitRunner }).git = git;
  return s;
}
/** git, each call noted, and held or refused by `before`. */
function watched(before: (args: string[]) => Promise<void> | void = () => {}): GitRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (cwd, args, opts) => (calls.push(args), await before(args), GIT.run(cwd, args, opts)),
    lines: async (cwd, args, on, sep) => (calls.push(args), await before(args), GIT.lines(cwd, args, on, sep)),
  };
}
const NO_GIT = watched(() => Promise.reject(new Error("no git here")));

const READ = { id: "flush", title: "A page", type: "guide", path: PATH, status: "canonical", owner_team: "platform", last_verified: "2026-10-15", due: "2027-01-13", sla_state: "fresh", citable: true, review_every: "90d", acl: "internal", supersedes: [], applies_to: [], flags: [] };
const GONE = [{ path: "scripts/flush_queue.sh", removed: "2026-10-20" }];

describe("an agent's read of a page that names a file that's gone", () => {
  it("says which and when it went, and still gives the page as citable", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service(flush().root)).connect(serverSide);
    const client = new Client({ name: "gone-test", version: "0" });
    await client.connect(clientSide);
    cleanups.push(() => client.close());
    expect((await client.callTool({ name: "read", arguments: { id: "flush" } })).structuredContent).toEqual({ ...READ, content: BODY, names_gone: GONE, note: `${NOTE} ${CITE}` });
  });

  it("says it of one given with include_stale, without calling it citable, and nothing where the text is left out", async () => {
    const s = service(flush(BODY, { status: "draft" }).root);
    const asked = await s.read({ id: "flush", include_stale: true });
    expect(asked).toMatchObject({ citable: false, content: BODY, names_gone: GONE });
    expect(asked).toHaveProperty("note", NOTE);
    const git = watched();
    const withheld = await service(flush(BODY, { status: "draft" }).root, LOCAL_IDENTITY, git).read({ id: "flush" });
    expect(withheld).not.toHaveProperty("content");
    expect(withheld).not.toHaveProperty("names_gone");
    expect(git.calls).toEqual([]);
  });

  it("goes before what else the note says, such as a link to where the truth lives, and there in short", async () => {
    const link = "https://wiki.example.com/flush";
    const { note, ...r } = await service(flush(BODY, { source_of_truth: link }).root).read({ id: "flush" }) as { note: string };
    expect(r).toMatchObject({ source_of_truth: { where: "elsewhere", url: link }, names_gone: GONE });
    const [gone, truth] = ["Files this page names are gone from its repository (`names_gone`), so a step that uses one will fail: tell the user before they reach it.", "What the page says is kept up to date at the link in `source_of_truth`: if your answer relies on it, say so and give the user the link."];
    expect(note).toBe(`${gone} ${truth} ${CITE}`);
    const draft = (await service(flush(BODY, { source_of_truth: link, status: "draft" }).root).read({ id: "flush", include_stale: true })) as { note: string };
    expect(draft).toMatchObject({ source_of_truth: { where: "elsewhere", url: link }, names_gone: GONE });
    expect(draft.note).toBe(`${gone} ${truth}`);
  });

  it("names five at most, the longest gone first, and says how many more", async () => {
    const all = Array.from({ length: GONE_SHOWN + 2 }, (_, i) => `scripts/s${i}.sh`);
    const g = repoOf({ [PATH]: page({ id: "flush" }, `# A\n\n${all.map((p) => `Run \`${p}\`.\n`).join("\n")}`), ...Object.fromEntries(all.map((p) => [p, p])) });
    g.remove("scripts/s6.sh");
    g.commit("2026-09-10");
    g.remove(...all);
    g.commit("2026-10-20");
    const r = await service(g.root).read({ id: "flush" });
    expect(r).toMatchObject({ names_gone: [{ path: "scripts/s6.sh", removed: "2026-09-10" }, ...all.slice(0, 4).map((path) => ({ path, removed: "2026-10-20" }))], names_gone_others: 2 });
    // At the limit there's nothing more to count.
    const five = await service(flush(`# A\n\n${all.slice(0, 5).map((p) => `Run \`${p}\`.\n`).join("\n")}`, {}, all.slice(0, 5)).root).read({ id: "flush" });
    expect(five).toHaveProperty("names_gone.length", 5);
    expect(five).not.toHaveProperty("names_gone_others");
  });

  it("answers as before, to the byte, where every file is there, where none ever was, and where there's no git to ask", async () => {
    for (const body of ["# A\n\nSome prose.\n", "# A\n\nRun `scripts/other.sh`, then:\n\n```sh\nsh scripts/other.sh --config config/my-app.yaml\n```\n"]) {
      const { root } = flush(body);
      const plain = JSON.stringify(await service(root, LOCAL_IDENTITY, NO_GIT).read({ id: "flush" }));
      expect(plain).not.toMatch(/gone/);
      expect(JSON.stringify(await service(root).read({ id: "flush" }))).toBe(plain);
    }
  });

  it("says nothing in a shallow clone, and reads no tree or history there", async () => {
    const { root } = flush();
    const plain = JSON.stringify(await service(root, LOCAL_IDENTITY, NO_GIT).read({ id: "flush" }));
    const shallow = join(mkdtempSync(join(tmpdir(), "docsworth-gone-shallow-")), "clone");
    cleanups.push(() => rmSync(dirname(shallow), { recursive: true, force: true }));
    gitIn(root)(["clone", "-q", "--depth", "1", `file://${root}`, shallow]);
    const git = watched();
    expect(JSON.stringify(await service(shallow, LOCAL_IDENTITY, git).read({ id: "flush" }))).toBe(plain);
    expect(git.calls.filter((args) => args.some((a) => /^(log|ls-tree|blame)$/.test(a)))).toEqual([]);
  });

  it("asks git nothing for a page that names no path, and nothing of the page's own history where no path could be gone", async () => {
    const git = watched();
    await service(flush("# A\n\nSome prose, and `make deploy`.\n").root, LOCAL_IDENTITY, git).read({ id: "flush" });
    expect(git.calls).toEqual([]);
    await service(flush("# A\n\nRun `scripts/other.sh` with `config/my-app.yaml`.\n").root, LOCAL_IDENTITY, git).read({ id: "flush" });
    expect(git.calls.map((args) => args.find((a) => /^(log|blame|ls-tree|rev-parse|config)$/.test(a)))).toEqual(["rev-parse", "config", "ls-tree", "log"]);
    expect(git.calls.some((args) => args.includes(PATH))).toBe(false);
  });

  it("of a page whose change waits (local mode), goes by the verified version it gives", async () => {
    const g = flush();
    const s = service(g.root, { ...LOCAL_IDENTITY, teams: new Set(["platform"]), canWrite: true });
    await s.proposeEdit({ id: "flush", edits: [{ old: "scripts/flush_queue.sh", new: "scripts/other.sh" }], reason: "r" });
    expect(await s.read({ id: "flush" })).toMatchObject({ pending: true, content: BODY, names_gone: GONE });
  });

  it("finds one outside the pages' folder, at a path that a hidden page's files would have in it", async () => {
    const g = flush("# A\n");
    // The last by its text: written out whole, the page's own words would be redacted for it.
    const [outside, inside, named] = ["knowledge/security/vault.assets/run.sh", "kb/knowledge/security/vault.assets/load.sh", "knowledge/security/vault.md/dump.sh"];
    g.write({
      "kb/.knowledge/config.yaml": CONFIG,
      "kb/CODEOWNERS": OWNERS,
      [`kb/${PATH}`]: page({ id: "flush" }, `# A\n\nRun \`${outside}\`, \`${inside}\` and \`vault.md/dump.sh\`.\n`),
      "kb/knowledge/security/vault.md": page({ id: "pol-vault", acl: "security", owner_team: "security" }),
      ...Object.fromEntries([outside, inside, named].map((path) => [path, path])),
    });
    g.commit("2026-10-21");
    g.remove(outside, inside, named);
    g.commit("2026-10-22");
    const gone = async (who?: Identity) => {
      const s = service(join(g.root, "kb"), who);
      const read = (await s.read({ id: "flush" })) as { names_gone?: { path: string }[] };
      return [read.names_gone, (await s.uiGone({ id: "flush" }) as { files: { path: string }[] }).files].map((files) => files?.map((f) => f.path));
    };
    expect(await gone()).toEqual([[outside], [outside]]);
    expect(await gone(SECURITY)).toEqual([[inside, outside, named], [inside, outside, named]]);
  });

  it("finds one in a folder below the repository's top", async () => {
    const g = flush("# A\n\nRun `kb/tools/run.sh`.\n");
    g.write({ "kb/.knowledge/config.yaml": CONFIG, "kb/CODEOWNERS": OWNERS, [`kb/${PATH}`]: page({ id: "flush" }, "# A\n\nRun [it](../tools/run.sh).\n"), "kb/tools/run.sh": "r" });
    g.commit("2026-10-21");
    g.remove("kb/tools/run.sh");
    g.commit("2026-10-22");
    expect(await service(join(g.root, "kb")).read({ id: "flush" })).toMatchObject({ names_gone: [{ path: "kb/tools/run.sh", removed: "2026-10-22" }] });
  });
});

describe("asking git", () => {
  it("never makes a read fail", async () => {
    const { root } = flush();
    // Refused at the first call, at the tree, and as the page's own history is read.
    for (const at of ["rev-parse", "ls-tree", "--follow"]) {
      const git = watched((args) => {
        if (args.includes(at)) throw new Error("git is unwell");
      });
      // Its own HEAD, so nothing an earlier read kept answers for it.
      gitIn(root)(["commit", "-q", "--allow-empty", "-m", at], { GIT_AUTHOR_NAME: "T", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" });
      const r = await service(root, LOCAL_IDENTITY, git).read({ id: "flush" });
      expect(r, at).toMatchObject({ citable: true, content: BODY });
      expect(r, at).not.toHaveProperty("names_gone");
      expect(git.calls.flat(), at).toContain(at);
    }
  });

  it("tells what it can of the other pages where git fails on one", async () => {
    const g = repoOf({ [PATH]: page({ id: "flush" }, BODY), "knowledge/again.md": page({ id: "again" }, BODY), "scripts/flush_queue.sh": "f" });
    g.remove("scripts/flush_queue.sh");
    const commit = g.commit("2026-10-20").slice(0, 7);
    const git = watched((args) => {
      if (args.includes("--follow") && args.includes(PATH)) throw new Error("git is unwell");
    });
    const pages = [PATH, "knowledge/again.md"].map((path) => ({ path, raw: page({ id: path === PATH ? "flush" : "again" }, BODY), shown: BODY }));
    expect(await goneNamed(git, g.root, pages)).toEqual([[], [{ ...GONE[0], commit }]]);
    // Nor is the failure kept: asked again, it's there.
    expect(await goneNamed(GIT, g.root, pages.slice(0, 1))).toEqual([[{ ...GONE[0], commit }]]);
  });

  it("reads the whole history once for all who ask at once", async () => {
    const g = flush();
    g.write({ "knowledge/again.md": page({ id: "again" }, BODY), "knowledge/more.md": page({ id: "more" }, `More.\n\n${BODY}`) });
    g.commit("2026-10-21");
    const git = watched();
    // Each a session of its own, as on a server.
    await Promise.all(["flush", "again", "more"].map((id) => service(g.root, LOCAL_IDENTITY, git).read({ id })));
    expect(git.calls.filter((args) => args.includes("--diff-filter=D") && args.includes("--name-only"))).toHaveLength(1);
  });

  it("doesn't hold a read past its wait: it says nothing then, and the next read has it", async () => {
    let go = () => {};
    const held = new Promise<void>((r) => (go = r));
    const git = watched(() => held);
    const s = service(flush().root, LOCAL_IDENTITY, git);
    s.goneWait = 20;
    // Git is held for as long as this takes: whatever comes back came without it.
    expect(await Promise.race([s.read({ id: "flush" }), new Promise((r) => setTimeout(r, 10_000, "still waiting"))])).toEqual({ ...READ, content: BODY });
    go();
    s.goneWait = 60_000;
    expect(await s.read({ id: "flush" })).toMatchObject({ names_gone: GONE });
    // Worked out once: a page read again costs a look at HEAD.
    const before = git.calls.length;
    expect(await s.read({ id: "flush" })).toMatchObject({ names_gone: GONE });
    expect(git.calls.slice(before).map((a) => a[0])).toEqual(["rev-parse", "config"]);
  });

  it("waits a second at most", () => {
    const s = new KnowledgeService(flush().root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    cleanups.push(() => s.close());
    expect(s.goneWait).toBe(1000);
  });

  it("writes nothing in a folder outside git, whose hidden history a read never starts", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-gone-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    for (const [path, text] of Object.entries({ ".knowledge/config.yaml": CONFIG, CODEOWNERS: OWNERS, [PATH]: page({ id: "flush" }, BODY) })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    expect(await service(root).read({ id: "flush" })).toEqual({ ...READ, content: BODY });
    expect(existsSync(join(root, ".knowledge/git"))).toBe(false);
  });
});

describe("what the reader isn't shown", () => {
  const VAULT = { "knowledge/security/vault.md": page({ id: "vault", title: "Vault", acl: "security", owner_team: "security" }) };
  const names = (r: unknown) => ((r as { names_gone?: { path: string }[] }).names_gone ?? []).map((f) => f.path);

  it("isn't named: a script on a line redaction took, or in a hidden link's words", async () => {
    const body = "# A\n\n```sh\ncat scripts/dump.sh knowledge/security/vault.md\n```\n\n[Rotate with `scripts/keys.sh`](security/vault.md).\n";
    const g = repoOf({ ...VAULT, [PATH]: page({ id: "flush" }, body), "scripts/dump.sh": "d", "scripts/keys.sh": "k" });
    g.remove("scripts/dump.sh", "scripts/keys.sh");
    g.commit("2026-10-20");
    const outside = await service(g.root).read({ id: "flush" });
    expect(outside).not.toHaveProperty("names_gone");
    expect(outside).not.toHaveProperty("note");
    expect(names(await service(g.root, SECURITY).read({ id: "flush" }))).toEqual(["scripts/dump.sh", "scripts/keys.sh"]);
  });

  it("isn't given by a longer path than the page's: one that reads as a hidden page's is left out, and uncounted", async () => {
    // A folder once had the name a hidden page's file has now, and the page names a script in it by its ending.
    const g = repoOf({ [PATH]: page({ id: "flush" }, "# A\n\nRun `vault.md/run.sh`, then `scripts/flush_queue.sh`.\n"), "knowledge/security/ops/vault.md/run.sh": "r", "scripts/flush_queue.sh": "f" });
    g.remove("knowledge/security/ops", "scripts/flush_queue.sh");
    g.write({ "knowledge/security/ops/vault.md": VAULT["knowledge/security/vault.md"]! });
    g.commit("2026-10-20");
    const outside = await service(g.root).read({ id: "flush" });
    expect(outside).toMatchObject({ content: expect.stringContaining("`vault.md/run.sh`"), names_gone: GONE });
    // Who can see that page is given it, and the session is tainted by its path.
    const s = service(g.root, SECURITY);
    expect(names(await s.read({ id: "flush" }))).toEqual(["knowledge/security/ops/vault.md/run.sh", "scripts/flush_queue.sh"]);
    expect([...(s as unknown as { tainted: Set<string> }).tainted]).toEqual(["security"]);
  });

  it("isn't told of a page, or of a gone file, that they can't see or that isn't there", async () => {
    const g = repoOf({ ...VAULT, "knowledge/security/vault.md": page({ id: "vault", acl: "security", owner_team: "security" }, BODY) });
    g.remove("scripts/flush_queue.sh");
    const git = watched();
    const refused = (id: string) => service(g.root, LOCAL_IDENTITY, git).read({ id }).then(() => null, (e: { code: string; message: string }) => [e.code, e.message.replace(id, "…")]);
    expect(await refused("vault")).toEqual(await refused("never-was"));
    expect(await refused("vault")).toEqual(["not_found", "no page with id `…`"]);
    expect(git.calls).toEqual([]);
  });

  it("goes by the text it gives: a page changed while git was read is told nothing of the old one", async () => {
    const g = flush();
    let changed = false;
    const git = watched(() => {
      if (changed) return;
      changed = true;
      g.write({ [PATH]: page({ id: "flush" }, "# A\n\nAll by hand now.\n") });
    });
    const s = service(g.root, LOCAL_IDENTITY, git);
    const asked = s.read({ id: "flush" });
    await new Promise((r) => setTimeout(r, 0));
    s["loader"].invalidate();
    const r = await asked;
    expect(r).toMatchObject({ content: "# A\n\nAll by hand now.\n" });
    expect(r).not.toHaveProperty("names_gone");
  });

  // The same pages in two repositories, that differ only in words this reader isn't shown: in one they name files that are
  // gone, in the other they don't. Every word of every answer must be the same.
  it("changes no answer", async () => {
    const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const OPEN = ["scripts/a.sh", "scripts/b.sh", "src/pay/c.ts", "deploy/d.yaml"];
    const SECRET = ["scripts/s.sh", "src/pay/t.ts", ...OPEN];
    const shown: ((p: string) => string)[] = [(p) => `Uses \`${p}\`.`, (p) => `\`\`\`sh\nsh ${p} --all\n\`\`\``, (p) => `See [the file](../${p}).`, (p) => `1. one\n2. run \`${p}\`\n3. three`, (p) => `| a | b |\n| --- | --- |\n| \`${p}\` | two |`];
    const hidden: ((p: string) => string)[] = [
      (p) => `See [the \`${p}\` runbook](security/vault.md) first.`,
      (p) => `[Rotate with\n\`${p}\`](security/vault.md) first.`,
      (p) => `\`\`\`sh\ncat ${p} knowledge/security/vault.md\n\`\`\``,
      (p) => `See [it](security/vault.md "in \`${p}\`").`,
      (p) => `- one\n- read <a href="security/vault.md">${p}</a>`,
      (p) => `[Rotate with\nUses \`${p}\`.\nand wait](security/vault.md).`,
    ];
    const seen = { named: 0, insiders: 0 };
    for (let seed = 1; seed <= 4; seed++) {
      const r = rng(seed);
      const both: [Record<string, string>, Record<string, string>][] = [[{}, {}], [{}, {}]];
      for (let n = 0; n < 12; n++) {
        const blocks = Array.from({ length: 2 + Math.floor(r() * 4) }, () => {
          if (r() < 0.5) return Array<string>(2).fill(pick(r, shown)(pick(r, [...OPEN, "scripts/still.sh", "scripts/never.sh"])));
          const make = pick(r, hidden);
          return [make(pick(r, SECRET)), make("scripts/still.sh")];
        });
        // A second version, for lines older than the page's newest change: an opening line, and other hidden words.
        const more = r() < 0.6;
        const make = pick(r, hidden);
        const later = [make(pick(r, SECRET)), make("scripts/still.sh")];
        for (const w of [0, 1] as const) {
          const body = blocks.map((b) => b[w]).join("\n\n");
          both[0]![w][`knowledge/p${n}.md`] = page({ id: `p${n}` }, `# P\n\n${body}\n`);
          both[1]![w][`knowledge/p${n}.md`] = page({ id: `p${n}` }, more ? `# P\n\nFirst.\n\n${body}\n\n${later[w]}\n` : `# P\n\n${body}\n`);
        }
      }
      const files = Object.fromEntries([...SECRET, "scripts/still.sh"].map((p) => [p, p]));
      const [made, control] = ([0, 1] as const).map((w) => {
        const g = repoOf({ ...VAULT, ...files, ...both[0]![w] });
        g.remove(...SECRET);
        g.commit("2026-10-10");
        g.write(both[1]![w]);
        g.commit("2026-10-20");
        return g.root;
      });
      const [a, b, insider] = [service(made!), service(control!), service(made!, SECURITY)];
      for (let n = 0; n < 12; n++) {
        const id = `p${n}`;
        const answer = await a.read({ id });
        expect(answer, `seed ${seed}: ${id}`).toEqual(await b.read({ id }));
        const theirs = names(answer);
        if (theirs.length) seen.named++;
        if (names(await insider.read({ id })).some((p) => !theirs.includes(p))) seen.insiders++;
      }
    }
    // The cases it's for were there: files named to this reader, and files named only to who may see the words.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
  }, 180_000);
});

describe("docsworth verify and docsworth alerts", { timeout: 120_000 }, () => {
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", ...args], { encoding: "utf8" });
    return { exit: r.status, out: r.stdout, err: r.stderr };
  };
  const OVERDUE = "knowledge/late.md";
  /** A repository with a page whose script went, one with two gone, an overdue one, and one with none. */
  function reports() {
    const g = repoOf({
      [PATH]: page({ id: "flush" }, BODY),
      "knowledge/two.md": page({ id: "two" }, "# Two\n\nRun `scripts/b.sh`, `scripts/c.sh` and `scripts/d.sh`.\n"),
      [OVERDUE]: page({ id: "late", last_verified: "2026-01-01" }, BODY),
      "knowledge/fine.md": page({ id: "fine" }, "# Fine\n\nRun `scripts/other.sh`.\n"),
      "scripts/flush_queue.sh": "f",
      "scripts/b.sh": "b",
      "scripts/c.sh": "c",
      "scripts/d.sh": "d",
      "scripts/other.sh": "o",
    });
    g.remove("scripts/b.sh");
    const first = g.commit("2026-10-01").slice(0, 7);
    g.remove("scripts/flush_queue.sh", "scripts/c.sh", "scripts/d.sh");
    return { ...g, first, second: g.commit("2026-10-20").slice(0, 7) };
  }
  const NOTHING_COMMITTED = "Nothing is committed: this repository has no remote, so review the diff and commit it.\n";

  it("verify says, under its count, which of the pages it verified name one, and verifies them", () => {
    const { root, first, second, git } = reports();
    const said = [
      "2 pages name a file that's gone, so a step that uses it will fail:",
      `  ${PATH}: scripts/flush_queue.sh, removed 2026-10-20 (${second})`,
      `  knowledge/two.md: scripts/b.sh, removed 2026-10-01 (${first})`,
      `  knowledge/two.md: scripts/c.sh, removed 2026-10-20 (${second})`,
      `  knowledge/two.md: scripts/d.sh, removed 2026-10-20 (${second})`,
      "",
    ].join("\n");
    const pages = [PATH, "knowledge/two.md", "knowledge/fine.md"].map((p) => join(root, p));
    expect(cli("verify", ...pages, "--dir", root, "--dry-run")).toEqual({ exit: 0, err: "", out: `\nWould verify 3 pages (0 already verified today, 0 left).\n${said}Dry run: nothing written.\n` });
    expect(cli("verify", ...pages, "--dir", root)).toEqual({ exit: 0, err: "", out: `\nVerified 3 pages (0 already verified today, 0 left).\n${said}${NOTHING_COMMITTED}` });
    expect(git(["diff", "--name-only"]).trim().split("\n")).toEqual(["knowledge/fine.md", PATH, "knowledge/two.md"]);
  });

  it("verify goes by the page as it is now, and says nothing where none names one", () => {
    const { root, write, second } = reports();
    // Mended, not yet committed.
    write({ [PATH]: page({ id: "flush" }, BODY.replace("scripts/flush_queue.sh", "scripts/other.sh")) });
    expect(cli("verify", join(root, PATH), "--dir", root).out).toBe(`\nVerified 1 page (0 already verified today, 0 left).\n${NOTHING_COMMITTED}`);
    expect(cli("verify", join(root, OVERDUE), "--dir", root).out).toBe(`\nVerified 1 page (0 already verified today, 0 left).\n1 page names a file that's gone, so a step that uses it will fail:\n  ${OVERDUE}: scripts/flush_queue.sh, removed 2026-10-20 (${second})\n${NOTHING_COMMITTED}`);
  });

  it("alerts says `ok, but` of it, before what's ok, and gives it in its JSON; and changes neither how the page stands nor what --fail does", () => {
    const { root, first, second, write } = reports();
    const rule = (alert: string, path: string) => `      - alert: ${alert}\n        expr: up == 0\n        annotations: { runbook_url: ${path} }\n`;
    write({ "rules/a.yml": `groups:\n  - name: g\n    rules:\n${rule("Flush", PATH)}${rule("Two", "knowledge/two.md")}${rule("Fine", "knowledge/fine.md")}` });
    const r = cli("alerts", join(root, "rules"), "--dir", root, "--fail");
    expect(r).toMatchObject({ exit: 0, err: "" });
    expect(r.out.replaceAll(join(root, "rules/a.yml"), "a.yml").split("\n").map((l) => l.replace(/ {2,}/g, "  "))).toEqual([
      `ok, but  Flush  a.yml  ${PATH}; names a file that's gone: scripts/flush_queue.sh`,
      "ok, but  Two  a.yml  knowledge/two.md; names 3 files that are gone: scripts/b.sh, scripts/c.sh and 1 more",
      "ok  Fine  a.yml  knowledge/fine.md",
      "",
      "3 alerts: 3 ok (2 to check)",
      "",
    ]);
    const { alerts } = JSON.parse(cli("alerts", join(root, "rules"), "--dir", root, "--json").out) as { alerts: { alert: string; state: string; names_gone?: unknown }[] };
    expect(alerts.map((a) => [a.alert, a.state, a.names_gone])).toEqual([
      ["Fine", "ok", undefined],
      ["Flush", "ok", [{ ...GONE[0], commit: second }]],
      ["Two", "ok", [{ path: "scripts/b.sh", removed: "2026-10-01", commit: first }, { path: "scripts/c.sh", removed: "2026-10-20", commit: second }, { path: "scripts/d.sh", removed: "2026-10-20", commit: second }]],
    ]);
    write({ "rules/a.yml": `groups:\n  - name: g\n    rules:\n${rule("Late", OVERDUE)}` });
    const late = cli("alerts", join(root, "rules"), "--dir", root, "--fail");
    expect(late.exit).toBe(1);
    expect(late.out).toMatch(/^overdue .* days ago, @platform; names a file that's gone: scripts\/flush_queue\.sh\n/);
  });
});
