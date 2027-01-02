import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { changedOnDisk, type CopyOp, FolderLander } from "../src/core/landing.js";
import { extractLinks, loadRepo, type Page, parsePage, resolveLink, served } from "../src/core/repo.js";
import { IdentityProvider } from "../src/core/identity.js";
import { localFilePath } from "../src/core/local-identity.js";
import { lintRepo } from "../src/core/lint.js";
import { DRAFT_FIELDS_NOTE, DRAFT_NOTE, INSTRUCTIONS, LOCAL_INSTRUCTIONS, LOCAL_WRITE_TOOLS, PENDING_NOTE, polishPrompt } from "../src/core/mcp/text.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService, type ReadPage, RepoLoader } from "../src/core/service.js";
import { sessionContext } from "../src/core/session-context.js";
import { COPIES_DIR, copyPath, listCopies, readCopy, removeCopy } from "../src/core/verified-copies.js";
import { EMPTY_CHANGE, gitBlobSha } from "../src/core/writes.js";
import { GitHubClient } from "../src/core/github.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, NOW } from "./helpers.js";
import { png } from "./image-fixtures.js";

// While an agent's change to a canonical page waits for a person (local mode), agents are answered
// from the page's verified copy. The first tests are the copy's own rules: when one is served, that
// nothing else is, and that a load serves copies from one state of the folder only.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const COPY = `${COPIES_DIR}/rb-deploy-prod.md`;

/** The acme example, a folder in no repository, with `rb-deploy-prod` made a draft and its verified copy kept, as the draft rule's write leaves it. */
function waiting() {
  const copy = copyAcme();
  cleanups.push(copy.cleanup);
  const root = copy.root;
  const abs = (rel: string) => join(root, rel);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(abs(rel)), { recursive: true });
    writeFileSync(abs(rel), text);
  };
  const verified = readFileSync(abs(DEPLOY), "utf8");
  const draft = verified.replace("status: canonical", "status: draft").replace("for at least 30 minutes", "for at least 45 minutes");
  write(DEPLOY, draft);
  write(COPY, verified);
  const load = () => loadRepo(root, loadConfig(root), { now: NOW });
  const servedFor = (id = "rb-deploy-prod") => {
    const repo = load();
    const page = repo.byId.get(id)!;
    return { repo, page, served: served(repo, page) };
  };
  return { root, abs, write, verified, draft, load, servedFor };
}

describe("a verified copy is served only when it stands for its page (A5, R5)", () => {
  it("serves a canonical copy of a draft, parsed at the draft's path; the files stay the files", () => {
    const { servedFor, load } = waiting();
    const { repo, page, served: s } = servedFor();
    expect(page.status).toBe("draft");
    expect(page.body).toContain("for at least 45 minutes");
    expect(s).not.toBe(page);
    expect(s).toMatchObject({ id: "rb-deploy-prod", status: "canonical", path: DEPLOY, owner_team: "platform", acl: page.acl, last_verified: "2026-10-15" });
    expect(s.body).toContain("for at least 30 minutes");
    // Nothing but `served` gives the copy: every list a write or a person's view reads is the files.
    expect(repo.byId.get("rb-deploy-prod")).toBe(page);
    expect(repo.byPath.get(DEPLOY)).toBe(page);
    expect(repo.pages).toContain(page);
    expect(repo.pages).not.toContain(s);
    expect(repo.copies).toEqual([]);
    expect(load().copiesUnsettled).toBeUndefined();
  });

  // Each condition alone, the rest as above: no copy is served, and lint is told why.
  const cases: [string, (w: ReturnType<typeof waiting>) => void, string][] = [
    ["the page isn't a draft", (w) => w.write(DEPLOY, w.verified), "its page `rb-deploy-prod` isn't a draft"],
    ["the page was retired", (w) => w.write(DEPLOY, w.draft.replace("status: draft", "status: deprecated")), "its page `rb-deploy-prod` isn't a draft"],
    ["the copy isn't canonical", (w) => w.write(COPY, w.verified.replace("status: canonical", "status: draft")), "isn't canonical"],
    ["the copy's id isn't the page's", (w) => w.write(COPY, w.verified.replace("id: rb-deploy-prod", "id: rb-deploy-other")), "its id isn't its page's (`rb-deploy-prod`)"],
    ["the copy's owner isn't the page's", (w) => w.write(COPY, w.verified.replace("owner_team: platform", "owner_team: payments")), "its owner_team isn't its page's (`rb-deploy-prod`)"],
    ["the copy's audience isn't the page's", (w) => w.write(COPY, w.verified.replace("owner_team: platform\n", "owner_team: platform\nacl: security\n")), "its acl isn't its page's (`rb-deploy-prod`)"],
    ["the page's audience was narrowed by hand", (w) => w.write(DEPLOY, w.draft.replace("owner_team: platform\n", "owner_team: platform\nacl: security\n")), "its acl isn't its page's (`rb-deploy-prod`)"],
    ["the copy isn't a valid page", (w) => w.write(COPY, "no frontmatter at all\n"), "isn't a valid page"],
  ];
  for (const [name, change, problem] of cases)
    it(`serves nothing when ${name}`, () => {
      const w = waiting();
      change(w);
      const { repo, page, served: s } = w.servedFor();
      expect(s).toBe(page);
      expect(repo.verified?.size).toBe(0);
      expect(repo.copies).toEqual([{ path: COPY, problem }]);
    });

  it("serves nothing for a copy that names no page", () => {
    const w = waiting();
    renameSync(w.abs(COPY), w.abs(`${COPIES_DIR}/rb-gone.md`));
    const repo = w.load();
    expect(repo.verified?.size).toBe(0);
    expect(repo.copies).toEqual([{ path: `${COPIES_DIR}/rb-gone.md`, problem: "names no page" }]);
  });

  it("reads no copy through a link, a directory, or a name that isn't a page id", () => {
    const w = waiting();
    // A link to a file that would otherwise be a perfect copy.
    w.write("elsewhere/copy.md", w.verified);
    unlinkSync(w.abs(COPY));
    symlinkSync(w.abs("elsewhere/copy.md"), w.abs(COPY));
    mkdirSync(w.abs(`${COPIES_DIR}/rb-rollback-deploy.md`));
    w.write(`${COPIES_DIR}/Not An Id.md`, w.verified);
    w.write(`${COPIES_DIR}/rb-deploy-prod.txt`, w.verified);
    const repo = w.load();
    expect(repo.verified?.size).toBe(0);
    expect(repo.copies).toEqual([
      { path: `${COPIES_DIR}/Not An Id.md`, problem: "isn't named for a page id" },
      { path: `${COPIES_DIR}/rb-deploy-prod.md`, problem: "isn't a regular file" },
      { path: `${COPIES_DIR}/rb-deploy-prod.txt`, problem: "isn't named for a page id" },
      { path: `${COPIES_DIR}/rb-rollback-deploy.md`, problem: "isn't a regular file" },
    ]);
  });

  it("reads no copy when .knowledge/verified, or .knowledge, is a link", () => {
    const w = waiting();
    renameSync(w.abs(COPIES_DIR), w.abs("elsewhere"));
    symlinkSync(w.abs("elsewhere"), w.abs(COPIES_DIR));
    expect(w.servedFor().repo.verified?.size).toBe(0);
    expect(w.load().copies).toEqual([{ path: COPIES_DIR, problem: "isn't a directory of the folder's own, so no copy in it is read" }]);

    const v = waiting();
    renameSync(v.abs(".knowledge"), v.abs("dot-knowledge"));
    symlinkSync(v.abs("dot-knowledge"), v.abs(".knowledge"));
    expect(listCopies(v.root)).toEqual({ files: [], problems: [] });
    expect(v.load().verified?.size).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("serves nothing for a copy it can't read", () => {
    const w = waiting();
    chmodSync(w.abs(COPY), 0o000);
    cleanups.unshift(() => chmodSync(w.abs(COPY), 0o644));
    const repo = w.load();
    expect(repo.verified?.size).toBe(0);
    expect(repo.copies).toEqual([{ path: COPY, problem: "can't be read" }]);
  });

  it("reads nothing when the file isn't the one the listing saw", () => {
    const w = waiting();
    const [file] = listCopies(w.root).files;
    expect(readCopy(w.root, file!)?.toString("utf8")).toBe(w.verified);
    // Another file put in its place since the listing: same name, another inode.
    w.write(`${COPIES_DIR}/other`, w.verified.replace("30 minutes", "3 minutes"));
    renameSync(w.abs(`${COPIES_DIR}/other`), w.abs(COPY));
    expect(readCopy(w.root, file!)).toBeNull();
  });

  it("removes no copy through a linked .knowledge/verified, whoever asks", () => {
    const w = waiting();
    renameSync(w.abs(COPIES_DIR), w.abs("elsewhere"));
    symlinkSync(w.abs("elsewhere"), w.abs(COPIES_DIR));
    expect(removeCopy(w.root, "rb-deploy-prod")).toBe(false);
    expect(readFileSync(w.abs("elsewhere/rb-deploy-prod.md"), "utf8")).toBe(w.verified);
  });

  it("names a copy only for an id that fits a file name", () => {
    expect(copyPath("rb-deploy-prod")).toBe(COPY);
    expect(copyPath("a".repeat(252))).toBe(`${COPIES_DIR}/${"a".repeat(252)}.md`);
    expect(copyPath("a".repeat(253))).toBeNull();
    expect(copyPath("../escape")).toBeNull();
    expect(copyPath("Upper")).toBeNull();
  });

  it("serves nothing in GitHub mode, whatever the folder holds", () => {
    const w = waiting();
    w.write(".knowledge/config.yaml", readFileSync(w.abs(".knowledge/config.yaml"), "utf8").replace("# repo: acme/knowledge", "repo: acme/knowledge"));
    const repo = w.load();
    expect(repo.verified).toBeUndefined();
    expect(repo.copies).toBeUndefined();
  });
});

describe("a load serves copies from one state of the folder", () => {
  /** A draft at knowledge/one/two/page.md whose verified copy links to target.md beside it. */
  function nested() {
    const w = waiting();
    const page = (status: string, link: string) =>
      `---\ntitle: Nested\nid: nested-page\ntype: guide\nstatus: ${status}\nowner_team: platform\nlast_verified: 2026-10-15\nreview_every: 90d\n---\n# Nested\n\nSee [the target](${link}).\n`;
    w.write("knowledge/one/two/target.md", `---\ntitle: Target\nid: nested-target\ntype: guide\nstatus: canonical\nowner_team: platform\nlast_verified: 2026-10-15\nreview_every: 90d\n---\n# Target\n`);
    w.write("knowledge/one/two/page.md", page("draft", "target.md"));
    w.write(`${COPIES_DIR}/nested-page.md`, page("canonical", "target.md"));
    return { ...w, page };
  }

  it("serves no copy from a load that saw a page move while it read, then the copy at the new path", () => {
    const w = nested();
    // The move a second process makes between this load's page read and its copy read: the page to
    // knowledge/new/page.md, and its copy's link rewritten for there.
    const move = () => {
      mkdirSync(w.abs("knowledge/new"), { recursive: true });
      renameSync(w.abs("knowledge/one/two/page.md"), w.abs("knowledge/new/page.md"));
      writeFileSync(w.abs(`${COPIES_DIR}/nested-page.md`), w.page("canonical", "../one/two/target.md"));
    };
    const config = loadConfig(w.root);
    const mixed = loadRepo(w.root, config, { now: NOW, afterPages: move });
    // The page was read at its old path; the copy, for its new one. Read there, its link would name
    // knowledge/one/one/two/target.md. So none is served.
    expect(resolveLink("knowledge/one/two/page.md", "../one/two/target.md")).toBe("knowledge/one/one/two/target.md");
    expect(mixed.byId.get("nested-page")!.path).toBe("knowledge/one/two/page.md");
    expect(mixed.copiesUnsettled).toBe(true);
    expect(mixed.verified?.size).toBe(0);

    const settled = loadRepo(w.root, config, { now: NOW });
    expect(settled.copiesUnsettled).toBeUndefined();
    const page = settled.byId.get("nested-page")!;
    const s = served(settled, page);
    expect(s.path).toBe("knowledge/new/page.md");
    expect(s.status).toBe("canonical");
    expect(extractLinks(s.body).map((l) => resolveLink(s.path, l))).toEqual(["knowledge/one/two/target.md"]);
  });

  it("serves no copy from a load that saw a copy written while it read", () => {
    const w = waiting();
    const mixed = loadRepo(w.root, loadConfig(w.root), { now: NOW, afterPages: () => writeFileSync(w.abs(COPY), w.verified.replace("Deploy to production", "Deploy to prod")) });
    expect(mixed.copiesUnsettled).toBe(true);
    expect(mixed.verified?.size).toBe(0);
  });

  it("serves no copy from a load that saw the first copy appear while it read", () => {
    const w = waiting();
    const kept = readFileSync(w.abs(COPY));
    rmSync(w.abs(COPIES_DIR), { recursive: true });
    const mixed = loadRepo(w.root, loadConfig(w.root), { now: NOW, afterPages: () => w.write(COPY, kept.toString("utf8")) });
    expect(mixed.copiesUnsettled).toBe(true);
    expect(mixed.verified?.size).toBe(0);
  });
});

describe("the shared loader loads again when a copy changes", () => {
  it("on a copy written, re-permissioned or removed, and not on Docsworth's other files in .knowledge", () => {
    const w = waiting();
    const loader = new RepoLoader(w.root, { now: () => NOW });
    cleanups.push(() => loader.close());
    const first = loader.current();
    expect(first.repo.verified?.size).toBe(1);
    // The usage log, the lock and the history live in .knowledge too: they change nothing here.
    writeFileSync(w.abs(".knowledge/usage.jsonl"), "{}\n");
    mkdirSync(w.abs(".knowledge/cache"), { recursive: true });
    expect(loader.current()).toBe(first);

    writeFileSync(w.abs(COPY), w.verified.replace("Deploy to production", "Deploy to prod"));
    const edited = loader.current();
    expect(edited).not.toBe(first);
    expect(served(edited.repo, edited.repo.byId.get("rb-deploy-prod")!).title).toBe("Deploy to prod");

    chmodSync(w.abs(COPY), 0o600);
    const chmodded = loader.current();
    expect(chmodded).not.toBe(edited);

    unlinkSync(w.abs(COPY));
    const removed = loader.current();
    expect(removed).not.toBe(chmodded);
    expect(removed.repo.verified?.size).toBe(0);
    expect(loader.current()).toBe(removed);
  });

  it("loads again after an unsettled load, at most three times in a row, then keeps the closed load until a change", () => {
    const w = waiting();
    const loader = new RepoLoader(w.root, { now: () => NOW });
    cleanups.push(() => loader.close());
    // Every load sees a page change while it reads (no watcher here, so only the flag reloads).
    const other = "knowledge/runbooks/hotfix-branch.md";
    let n = 0;
    loader.afterPages = () => writeFileSync(w.abs(other), `${readFileSync(w.abs(other), "utf8")}\nEdit ${++n}.\n`);
    const first = loader.current();
    expect(first.repo.copiesUnsettled).toBe(true);
    expect(first.repo.verified?.size).toBe(0);
    loader.current();
    const third = loader.current();
    expect(loader.loads).toBe(3);
    expect(third.repo.copiesUnsettled).toBe(true);
    // The bound: the closed load is kept, serving no copy, until something changes.
    expect(loader.current()).toBe(third);
    loader.afterPages = null;
    expect(loader.current()).toBe(third);
    writeFileSync(w.abs(COPY), w.verified.replace("Deploy to production", "Deploy to prod"));
    const settled = loader.current();
    expect(loader.loads).toBe(4);
    expect(settled.repo.copiesUnsettled).toBeUndefined();
    expect(settled.repo.verified?.size).toBe(1);
  });
});


async function refusal(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  return p.then(
    () => ({ message: "it didn't refuse" }),
    (e: Error & { code?: string }) => ({ ...(e.code ? { code: e.code } : {}), message: e.message }),
  );
}

/** A canonical page made a draft, as the draft rule does: what agents may be answered from at each point. */
describe("a folder write lands the copies with the page (A1, the lander)", () => {
  /** The acme folder as it is (rb-deploy-prod canonical, no copy), and a lander with `hook` after each file. */
  function canonical(hook?: (path: string) => void) {
    const copy = copyAcme();
    cleanups.push(copy.cleanup);
    const root = copy.root;
    const lander = new FolderLander(root, loadConfig(root), "Luke", () => {}, hook);
    const abs = (rel: string) => join(root, rel);
    return { root, lander, abs, read: (rel: string) => readFileSync(abs(rel)) };
  }
  const request = (transform: (t: string) => string, copies?: () => CopyOp[], path = DEPLOY) => ({
    verb: "propose" as const,
    pageId: "rb-deploy-prod",
    path,
    transform,
    copies,
    commitMessage: "m",
    title: "t",
    body: "b",
  });
  const toDraft = (t: string) => t.replace("status: canonical", "status: draft").replace("for at least 30 minutes", "for at least 45 minutes");

  /**
   * What a stop at this point would leave: loaded as it is on disk, no page is answered with agent
   * text as canonical. `verified`: the only body agents may get, canonical, for rb-deploy-prod.
   */
  function closed(root: string, verified: string[]) {
    const repo = loadRepo(root, loadConfig(root), { now: NOW });
    const page = repo.byId.get("rb-deploy-prod");
    if (!page) return;
    const s = served(repo, page);
    if (s.status === "canonical") expect(verified).toContain(s.body);
  }

  it("keeps the exact bytes the write read, before the page; a stop at either point cites no agent text", async () => {
    const points: string[] = [];
    const w = canonical((path) => {
      points.push(path);
      closed(w.root, [verifiedBody]);
    });
    // Bytes the page's text can't give back: a CRLF and a byte that isn't UTF-8.
    const raw = Buffer.concat([readFileSync(w.abs(DEPLOY)), Buffer.from("Line two\r\n\xff\n", "latin1")]);
    writeFileSync(w.abs(DEPLOY), raw);
    const verifiedBody = loadRepo(w.root, loadConfig(w.root), { now: NOW }).byId.get("rb-deploy-prod")!.body;
    await w.lander.landFile(request(toDraft, () => [{ id: "rb-deploy-prod", keep: DEPLOY }]));
    expect(points).toEqual([COPY, DEPLOY]);
    expect(w.read(COPY).equals(raw)).toBe(true);
    expect(w.read(DEPLOY).toString("utf8")).toContain("status: draft");
    const repo = loadRepo(w.root, loadConfig(w.root), { now: NOW });
    expect(served(repo, repo.byId.get("rb-deploy-prod")!).body).toBe(verifiedBody);
  });

  it("takes back every file when a step fails, at each point", async () => {
    for (const at of [COPY, DEPLOY]) {
      const w = canonical((path) => {
        if (path === at) throw new Error(`stopped at ${path}`);
      });
      const before = w.read(DEPLOY);
      expect(await refusal(w.lander.landFile(request(toDraft, () => [{ id: "rb-deploy-prod", keep: DEPLOY }])))).toEqual({ message: `stopped at ${at}` });
      expect(w.read(DEPLOY).equals(before)).toBe(true);
      expect(existsSync(w.abs(COPY))).toBe(false);
      // The directory the write made for it is gone too.
      expect(existsSync(w.abs(COPIES_DIR))).toBe(false);
    }
  });

  it("puts back the copy a write replaced, when the page's write fails", async () => {
    const w = canonical((path) => {
      if (path === DEPLOY) throw new Error("stopped");
    });
    mkdirSync(w.abs(COPIES_DIR));
    writeFileSync(w.abs(COPY), "a stale copy\n");
    await refusal(w.lander.landFile(request(toDraft, () => [{ id: "rb-deploy-prod", keep: DEPLOY }])));
    expect(w.read(COPY).toString("utf8")).toBe("a stale copy\n");
  });

  it("removes a copy after the page, and a removal alone is a change; nothing to remove is none", async () => {
    const points: string[] = [];
    const w = canonical((path) => points.push(path));
    mkdirSync(w.abs(COPIES_DIR));
    writeFileSync(w.abs(COPY), "left over\n");
    await w.lander.landFile(request((t) => t.replace("for at least 30 minutes", "for at least 31 minutes"), () => [{ id: "rb-deploy-prod", remove: true }]));
    expect(points).toEqual([DEPLOY, COPY]);
    expect(existsSync(w.abs(COPY))).toBe(false);

    writeFileSync(w.abs(COPY), "left over\n");
    await w.lander.landFile(request((t) => t, () => [{ id: "rb-deploy-prod", remove: true }]));
    expect(existsSync(w.abs(COPY))).toBe(false);
    expect(await refusal(w.lander.landFile(request((t) => t, () => [{ id: "rb-deploy-prod", remove: true }])))).toEqual({ message: EMPTY_CHANGE });
  });

  it("puts back a removed copy and the page when a step after the removal fails", async () => {
    const w = canonical((path) => {
      if (path === COPY) throw new Error("stopped");
    });
    mkdirSync(w.abs(COPIES_DIR));
    writeFileSync(w.abs(COPY), "left over\n");
    const before = w.read(DEPLOY);
    expect(await refusal(w.lander.landFile(request((t) => t.replace("30 minutes", "31 minutes"), () => [{ id: "rb-deploy-prod", remove: true }])))).toEqual({ message: "stopped" });
    expect(w.read(COPY).toString("utf8")).toBe("left over\n");
    expect(w.read(DEPLOY).equals(before)).toBe(true);
  });

  it("rewrites a copy last, after removing it first: a stop between leaves a draft with no copy", async () => {
    const w = waiting();
    const rewritten = w.verified.replace("# Deploy to production", "# Deployed to production");
    // The only texts agents may get as canonical: the copy before, and the copy rewritten.
    const bodies = [w.verified, rewritten].map((t) => (parsePage(DEPLOY, t) as Page).body);
    const states: { copy: boolean; draft: boolean }[] = [];
    const lander = new FolderLander(w.root, loadConfig(w.root), "Luke", () => {}, () => {
      states.push({ copy: existsSync(w.abs(COPY)), draft: readFileSync(w.abs(DEPLOY), "utf8").includes("status: draft") });
      closed(w.root, bodies);
    });
    const blob = gitBlobSha(readFileSync(w.abs(COPY)));
    await lander.landFile(request((t) => t.replace("for at least 45 minutes", "for at least 46 minutes"), () => [{ id: "rb-deploy-prod", rewrite: Buffer.from(rewritten), expect: blob }]));
    expect(states).toEqual([
      { copy: false, draft: true },
      { copy: false, draft: true },
      { copy: true, draft: true },
    ]);
    expect(readFileSync(w.abs(COPY), "utf8")).toContain("# Deployed to production");
  });

  it("refuses a rewrite of a copy that changed since its change was built", async () => {
    const w = waiting();
    const lander = new FolderLander(w.root, loadConfig(w.root), "Luke", () => {});
    const before = readFileSync(w.abs(DEPLOY));
    expect(await refusal(lander.landFile(request((t) => `${t}x`, () => [{ id: "rb-deploy-prod", rewrite: Buffer.from("x"), expect: "0".repeat(40) }])))).toEqual({ code: "unavailable", message: changedOnDisk("rb-deploy-prod") });
    expect(readFileSync(w.abs(DEPLOY)).equals(before)).toBe(true);
    expect(readFileSync(w.abs(COPY), "utf8")).toBe(w.verified);
  });

  it("writes and removes no copy through a link, and changes nothing when it won't write one", async () => {
    const w = canonical();
    mkdirSync(w.abs("elsewhere"));
    writeFileSync(w.abs("elsewhere/rb-deploy-prod.md"), "outside\n");
    symlinkSync(w.abs("elsewhere"), w.abs(COPIES_DIR));
    const before = w.read(DEPLOY);
    expect(await refusal(w.lander.landFile(request(toDraft, () => [{ id: "rb-deploy-prod", keep: DEPLOY }])))).toEqual({
      code: "unavailable",
      message: `\`${COPY}\` isn't a regular file in a directory of the folder's own, so Docsworth won't write \`rb-deploy-prod\`'s verified copy there`,
    });
    expect(w.read(DEPLOY).equals(before)).toBe(true);
    // A removal through the link removes nothing: only the page changes.
    await w.lander.landFile(request((t) => t.replace("30 minutes", "31 minutes"), () => [{ id: "rb-deploy-prod", remove: true }]));
    expect(readFileSync(w.abs("elsewhere/rb-deploy-prod.md"), "utf8")).toBe("outside\n");
  });

  it("refuses a write whose page id is too long for a copy's file name, writing nothing; the longest that fits keeps one", async () => {
    for (const [len, ok] of [
      [252, true],
      [253, false],
    ] as const) {
      const w = canonical();
      const id = "a".repeat(len);
      const path = "knowledge/runbooks/long.md";
      writeFileSync(w.abs(path), w.read(DEPLOY).toString("utf8").replace("id: rb-deploy-prod", `id: ${id}`));
      const before = w.read(path);
      const r = await refusal(w.lander.landFile({ ...request(toDraft, () => [{ id, keep: path }], path), pageId: id }));
      if (ok) {
        expect(r).toEqual({ message: "it didn't refuse" });
        expect(w.read(`${COPIES_DIR}/${id}.md`).equals(before)).toBe(true);
      } else {
        expect(r).toEqual({ code: "invalid", message: `\`${id}\`'s id is too long for a file name, so its verified version can't be kept while the change waits: give the page a shorter id first` });
        expect(w.read(path).equals(before)).toBe(true);
        expect(existsSync(w.abs(COPIES_DIR))).toBe(false);
      }
    }
  });
});

/** The acme folder in no repository, and a service for its local person, on the teams given (their own local.yaml). */
function folder(teams: string[] = ["platform"]) {
  const copy = copyAcme();
  cleanups.push(copy.cleanup);
  const home = mkdtempSync(join(tmpdir(), "docsworth-pending-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  writeFileSync(join(home, "gitconfig"), "");
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(localFilePath(env), `name: Luke\nrepos:\n  - path: ${copy.root}\n    teams: [${teams.join(", ")}]\n`);
  const root = copy.root;
  const service = (surface: "stdio" | "http" = "stdio") => {
    const s = new KnowledgeService(root, IdentityProvider.fromEnv(loadConfig(root), env, {}, root), () => NOW);
    s.surface = surface;
    cleanups.push(() => s.close());
    return s;
  };
  const abs = (rel: string) => join(root, rel);
  return { root, env, service, abs, bytes: (rel: string) => readFileSync(abs(rel)), text: (rel: string) => readFileSync(abs(rel), "utf8") };
}

const NOTE = "docsworth verify knowledge/runbooks/deploy-production.md";

describe("the draft rule's write keeps the page's verified version (A1, A2, A14)", () => {
  const FORMS: [string, Record<string, unknown>][] = [
    ["edits", { edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }] }],
    ["body", { body: "# Deploy to production\n\nAll new.\n" }],
    ["append", { append: "One more step." }],
    ["frontmatter", { frontmatter: { title: "Deploying to production" } }],
    ["edits and frontmatter", { edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], frontmatter: { review_every: "30d" } }],
    ["attachments", { attachments: [{ name: "flow.png", data: png().toString("base64") }], append: "![The flow](deploy-production.assets/flow.png)" }],
  ];
  for (const [form, args] of FORMS)
    it(`by ${form}: the bytes it read, beside the draft, and a note naming the way back`, async () => {
      const f = folder();
      const before = f.bytes(DEPLOY);
      const r = (await f.service().proposeEdit({ id: "rb-deploy-prod", reason: "r", ...args })) as { status: string; note?: string };
      expect(r.status).toBe("draft");
      expect(r.note).toContain(NOTE);
      expect(f.text(DEPLOY)).toContain("status: draft");
      expect(f.bytes(COPY).equals(before)).toBe(true);
    });

  it("by content: the whole file given, canonical as it was", async () => {
    const f = folder();
    const before = f.bytes(DEPLOY);
    const r = (await f.service().proposeEdit({ id: "rb-deploy-prod", reason: "r", content: before.toString("utf8").replace("for at least 30 minutes", "for at least 45 minutes") })) as { note?: string };
    expect(r.note).toContain(NOTE);
    expect(f.bytes(COPY).equals(before)).toBe(true);
  });

  it("leaves the copy as it is on a later write to the draft, and says nothing more", async () => {
    const f = folder();
    const s = f.service();
    const before = f.bytes(DEPLOY);
    await s.proposeEdit({ id: "rb-deploy-prod", append: "One.", reason: "r" });
    const r = (await s.proposeEdit({ id: "rb-deploy-prod", append: "Two.", reason: "r" })) as { status: string; note?: string };
    expect(r.status).toBe("draft");
    expect(r.note).toBeUndefined();
    expect(f.text(DEPLOY)).toContain("Two.");
    expect(f.bytes(COPY).equals(before)).toBe(true);
  });

  it("writes a stale copy over, when a canonical page with one left beside it changes", async () => {
    const f = folder();
    mkdirSync(f.abs(COPIES_DIR));
    writeFileSync(f.abs(COPY), "left over from before\n");
    const before = f.bytes(DEPLOY);
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "One.", reason: "r" });
    expect(f.bytes(COPY).equals(before)).toBe(true);
  });

  it("keeps no copy for a retire, or a move that changes nothing else", async () => {
    const f = folder();
    const s = f.service();
    const moved = (await s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })) as { status: string; note?: string };
    expect(moved.status).toBe("canonical");
    expect(moved.note).toBeUndefined();
    const retired = (await s.proposeEdit({ id: "rb-rollback-deploy", frontmatter: { status: "deprecated" }, reason: "r" })) as { status: string; note?: string };
    expect(retired.status).toBe("deprecated");
    expect(retired.note).toBeUndefined();
    expect(existsSync(f.abs(COPIES_DIR))).toBe(false);
  });

  it("moved and changed at once: the bytes it read, links rewritten for where it goes, and the new path in the note", async () => {
    const f = folder();
    const before = f.text(DEPLOY);
    const to = "knowledge/runbooks/deploy/production.md";
    const r = (await f.service().proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", append: "One more step.", reason: "r" })) as { status: string; note?: string };
    expect(r.status).toBe("draft");
    expect(r.note).toContain("docsworth verify knowledge/runbooks/deploy/production.md");
    const copy = f.text(COPY);
    expect(copy).toContain("status: canonical");
    expect(copy).not.toContain("One more step.");
    // Each of its links names, from the new place, the file it named from the old one.
    const was = (parsePage(DEPLOY, before) as Page).links.map((l) => resolveLink(DEPLOY, l));
    const now = (parsePage(to, copy) as Page).links.map((l) => resolveLink(to, l));
    expect(was.length).toBeGreaterThan(0);
    expect(now).toEqual(was);
    expect(copy).not.toBe(before);
  });

  it("refuses a change it can't keep the verified version of, and writes nothing (an id too long for a file name)", async () => {
    const f = folder();
    const id = "a".repeat(253);
    const path = "knowledge/runbooks/long.md";
    writeFileSync(f.abs(path), f.text(DEPLOY).replace("id: rb-deploy-prod", `id: ${id}`).replace("supersedes: [rb-deploy-legacy]\n", ""));
    const before = f.bytes(path);
    const e = await f
      .service()
      .proposeEdit({ id, append: "x", reason: "r" })
      .then(
        () => null,
        (err: { code: string; message: string }) => err,
      );
    expect(e).toMatchObject({ code: "invalid", message: `\`${id}\`'s id is too long for a file name, so its verified version can't be kept while the change waits: give the page a shorter id first` });
    expect(f.bytes(path).equals(before)).toBe(true);
  });

  it("keeps the copy the same way in a folder with no git at all", () => {
    const f = folder();
    const before = f.bytes(DEPLOY);
    const empty = mkdtempSync(join(tmpdir(), "docsworth-nogit-path-"));
    cleanups.push(() => rmSync(empty, { recursive: true, force: true }));
    const script = join(empty, "write.mjs");
    const service = pathToFileURL(join(import.meta.dirname, "../src/core/service.ts")).href;
    writeFileSync(
      script,
      `const { KnowledgeService } = await import(${JSON.stringify(service)});
const who = { mode: "local", login: "Luke", teams: new Set(["platform"]), repoAccess: true, canWrite: true };
const s = new KnowledgeService(${JSON.stringify(f.root)}, { get: async () => who, fresh: async () => who, github: null }, () => new Date("2026-11-02"));
const r = await s.proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
process.stdout.write(JSON.stringify(r));`,
    );
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const r = spawnSync(process.execPath, ["--import", tsx, script], { encoding: "utf8", env: { ...process.env, PATH: empty } });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ applied: true, status: "draft", history: null, note: expect.stringContaining(NOTE) });
    expect(existsSync(f.abs(".knowledge/git"))).toBe(false);
    expect(f.bytes(COPY).equals(before)).toBe(true);
  });
});

/** An agent's `read` of a repo page (never a mirrored one here). */
const readPage = (s: KnowledgeService, args: { id: string; include_stale?: boolean }) => s.read(args) as Promise<ReadPage>;

describe("agents are answered from the verified copy while the change waits (A3, A4, A6, A7, R4)", () => {
  const DRAFT_BODY = "# Deploy to production\n\nUse a bluegreen switch for every service now.\n";
  /** rb-deploy-prod changed by an agent: a new title and body (no canary in it), its copy kept. */
  async function changed(teams?: string[]) {
    const f = folder(teams);
    const s = f.service();
    await s.proposeEdit({ id: "rb-deploy-prod", body: DRAFT_BODY, frontmatter: { title: "Deploying to production" }, reason: "r" });
    return { ...f, s };
  }

  it("read: the verified version, citable, marked pending, with the note", async () => {
    const { s } = await changed();
    const r = await readPage(s, { id: "rb-deploy-prod" });
    expect(r).toMatchObject({ id: "rb-deploy-prod", title: "Deploy to production", status: "canonical", citable: true, pending: true, last_verified: "2026-10-15", flags: [] });
    expect(r.content).toContain("Argo Rollouts canary");
    expect(r.content).not.toContain("bluegreen");
    expect(r.draft_content).toBeUndefined();
    expect(r.note).toBe(PENDING_NOTE);
  });

  it("read with include_stale: the change too, as draft_content, never as content; none where the policy denies it", async () => {
    const { s, abs } = await changed();
    const r = await readPage(s, { id: "rb-deploy-prod", include_stale: true });
    expect(r.content).toContain("Argo Rollouts canary");
    expect(r.draft_content).toContain("bluegreen");
    expect(r.draft_content).not.toContain("Argo Rollouts canary");
    // Of the two texts, it says which one a rewrite starts from, and what the title it gives is.
    expect(r).toMatchObject({ title: "Deploy to production", draft_frontmatter: { title: "Deploying to production" } });
    expect(r.note).toBe(`${PENDING_NOTE} ${DRAFT_NOTE} ${DRAFT_FIELDS_NOTE}`);
    writeFileSync(abs(".knowledge/config.yaml"), `${readFileSync(abs(".knowledge/config.yaml"), "utf8")}policy:\n  include_stale: denied\n`);
    const denied = await readPage(s, { id: "rb-deploy-prod", include_stale: true });
    expect(denied.citable).toBe(true);
    expect(denied.draft_content).toBeUndefined();
    expect(denied.note).toBe(PENDING_NOTE);
    expect(JSON.stringify(denied)).not.toContain("Deploying");
  });

  describe("the fields that wait (`draft_frontmatter`)", () => {
    const stale = (s: KnowledgeService) => readPage(s, { id: "rb-deploy-prod", include_stale: true });
    /** A folder whose rb-deploy-prod has `was` in its verified copy and `now` in its file, each a change to the page's bytes. */
    function between(was: (page: string) => string, now: (page: string) => string, teams?: string[]) {
      const f = folder(teams);
      const page = f.text(DEPLOY);
      mkdirSync(f.abs(COPIES_DIR), { recursive: true });
      writeFileSync(f.abs(COPY), was(page));
      writeFileSync(f.abs(DEPLOY), now(page).replace("status: canonical", "status: draft"));
      return f.service();
    }
    const title = (v: string) => (page: string) => page.replace(/^title: .*$/m, `title: ${JSON.stringify(v)}`);
    const description = (v: string) => (page: string) => page.replace(/^description: .*$/m, `description: ${JSON.stringify(v)}`);

    it("gives each field propose_edit sets, as the file has it, beside the verified ones; and not status, which the change didn't choose", async () => {
      const f = folder();
      const s = f.service();
      const fields = { title: "Ship to production", type: "guide", review_every: "30d", description: "How we ship." } as const;
      await s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { ...fields }, reason: "r" });
      const r = await stale(s);
      expect(r.draft_frontmatter).toEqual(fields);
      expect(r).toMatchObject({ title: "Deploy to production", type: "runbook", status: "canonical", citable: true, pending: true });
      expect(r.review_every).not.toBe("30d");
      expect(r.note).toBe(`${PENDING_NOTE} ${DRAFT_NOTE} ${DRAFT_FIELDS_NOTE}`);
      // It's the change, given only when asked for.
      const plain = await readPage(s, { id: "rb-deploy-prod" });
      expect(plain).not.toHaveProperty("draft_frontmatter");
      expect(plain.note).toBe(PENDING_NOTE);
      expect(JSON.stringify(plain)).not.toMatch(/Ship to production|How we ship/);
    });

    it("gives only what differs, null for a description the change removes, and nothing for a change to the text alone", async () => {
      const removed = between((page) => page, (page) => page.replace(/^description: .*\n/m, ""));
      expect((await stale(removed)).draft_frontmatter).toEqual({ description: null });
      const text = between((page) => page, (page) => `${page}\nOne more line.\n`);
      const r = await stale(text);
      expect(r.draft_content).toContain("One more line.");
      expect(r).not.toHaveProperty("draft_frontmatter");
      expect(r.note).toBe(`${PENDING_NOTE} ${DRAFT_NOTE}`);
      // Nor on a page with no change waiting.
      const none = await readPage(folder().service(), { id: "rb-deploy-prod", include_stale: true });
      expect(none).not.toHaveProperty("draft_frontmatter");
    });

    it("shows a reader a link to a page they can't see as the text does, and its team the link", async () => {
      const LINK = "See [the vault steps](../security/rotate-db-credentials.md)";
      for (const [field, set] of [["title", title(LINK)], ["description", description(LINK)]] as const) {
        const seen = await stale(between((page) => page, set));
        expect(seen.draft_frontmatter, field).toEqual({ [field]: "See [restricted page]" });
        expect(JSON.stringify(seen), field).not.toMatch(/rotate-db-credentials|vault steps/);
        const team = await stale(between((page) => page, set, ["platform", "security"]));
        expect(team.draft_frontmatter, field).toEqual({ [field]: LINK });
      }
    });

    it("says nothing of a change to only what a reader can't see", async () => {
      const link = (label: string) => `See [${label}](../security/rotate-db-credentials.md)`;
      for (const [field, set] of [["title", title], ["description", description]] as const) {
        const r = await stale(between(set(link("old label")), set(link("new label"))));
        expect(r, field).toMatchObject({ pending: true });
        expect(r, field).not.toHaveProperty("draft_frontmatter");
        expect(r.note, field).toBe(`${PENDING_NOTE} ${DRAFT_NOTE}`);
        // Its team is told.
        const team = await stale(between(set(link("old label")), set(link("new label")), ["platform", "security"]));
        expect(team.draft_frontmatter, field).toEqual({ [field]: link("new label") });
      }
    });
  });

  it("search: the copy's text is what matches and what's cut, marked pending; the change's words find nothing", async () => {
    const { s } = await changed();
    const hit = await s.search({ query: "argo rollouts canary" });
    const r = hit.results.find((x) => x.id === "rb-deploy-prod")!;
    expect(r).toMatchObject({ title: "Deploy to production", status: "canonical", citable: true, pending: true });
    expect(r.snippet.toLowerCase()).toContain("canary");
    expect(hit.note).toContain(PENDING_NOTE);
    const miss = await s.search({ query: "bluegreen switch" });
    expect([...miss.results, ...miss.excluded].map((x) => x.id)).not.toContain("rb-deploy-prod");
  });

  it("search filters by what agents are shown: the copy's type, not the change's", async () => {
    const f = folder();
    const s = f.service();
    await s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { type: "guide" }, append: "x", reason: "r" });
    const asRunbook = await s.search({ query: "argo rollouts canary", type: "runbook" });
    expect(asRunbook.results.map((x) => x.id)).toContain("rb-deploy-prod");
    const asGuide = await s.search({ query: "argo rollouts canary", type: "guide" });
    expect(asGuide.results.map((x) => x.id)).not.toContain("rb-deploy-prod");
  });

  it("list, by directory and by type: the copy's title and status, marked pending", async () => {
    const { s } = await changed();
    const byDir = (await s.list({ path: "runbooks" })) as { pages: { id: string }[] };
    const byType = (await s.list({ type: "runbook" })) as { pages: { id: string }[] };
    for (const pages of [byDir.pages, byType.pages])
      expect(pages.find((p) => p.id === "rb-deploy-prod")).toMatchObject({ title: "Deploy to production", status: "canonical", citable: true, pending: true });
    // A page with no change waiting says nothing of one.
    expect(byDir.pages.find((p) => p.id === "rb-rollback-deploy")).not.toHaveProperty("pending");
  });

  it("past its review date the copy is excluded as one, and stale lists it by the copy's title; the web app's overview by the file's", async () => {
    const { s, abs, root, env } = await changed();
    writeFileSync(abs(COPY), readFileSync(abs(COPY), "utf8").replace("last_verified: 2026-10-15", "last_verified: 2026-01-02"));
    const r = await readPage(s, { id: "rb-deploy-prod" });
    expect(r).toMatchObject({ citable: false, pending: true, gate_reason: "past review date (due 2026-04-02), owned by platform" });
    expect(r.content).toBeUndefined();
    const found = await s.search({ query: "argo rollouts canary" });
    expect(found.excluded.find((x) => x.id === "rb-deploy-prod")).toMatchObject({ title: "Deploy to production", reason: "past review date (due 2026-04-02), owned by platform" });
    const stale = (await s.stale()).pages.find((p) => p.id === "rb-deploy-prod");
    expect(stale).toMatchObject({ title: "Deploy to production", reason: "overdue", pending: true });
    const web = new KnowledgeService(root, IdentityProvider.fromEnv(loadConfig(root), env, {}, root), () => NOW);
    web.surface = "http";
    cleanups.push(() => web.close());
    // The file is a draft dated as the copy's change left it: the overview shows the file, not the copy.
    const overview = (await web.uiOverview({})) as { stale: { id: string; title: string; pending?: true }[]; totals: { draft: number } };
    expect(overview.totals.draft).toBeGreaterThan(0);
    for (const e of overview.stale.filter((x) => x.id === "rb-deploy-prod")) {
      expect(e.title).toBe("Deploying to production");
      expect(e).not.toHaveProperty("pending");
    }
  });

  it("the web app's page and search show the file: the change, as a draft, no copy", async () => {
    const { root, env } = await changed();
    const web = new KnowledgeService(root, IdentityProvider.fromEnv(loadConfig(root), env, {}, root), () => NOW);
    web.surface = "http";
    cleanups.push(() => web.close());
    const page = (await web.uiPage({ id: "rb-deploy-prod" })) as { title: string; status: string; content: string; pending?: true };
    expect(page).toMatchObject({ title: "Deploying to production", status: "draft" });
    expect(page.content).toContain("bluegreen");
    expect(page).not.toHaveProperty("pending");
    const found = (await web.uiSearch({ query: "bluegreen", include_stale: true })) as { results: { id: string }[] };
    expect(found.results.map((r) => r.id)).toContain("rb-deploy-prod");
  });

  it("an edit that misses on a page with a change waiting says the file isn't the verified version", async () => {
    const { s } = await changed();
    const e = await s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "Argo Rollouts canary", new: "x" }], reason: "r" }).then(
      () => null,
      (err: { code: string; message: string }) => ({ code: err.code, message: err.message }),
    );
    expect(e).toEqual({
      code: "invalid",
      message:
        "edit 1: `old` text not found in the current page; `rb-deploy-prod` has a change waiting for its owning team to verify, so its file isn't the verified version `read` returns: `read` it with `include_stale` for the file's text (`draft_content`), and edit that",
    });
    // A miss on a page with no change waiting is as it was.
    const plain = await s.proposeEdit({ id: "rb-rollback-deploy", edits: [{ old: "not on the page", new: "x" }], reason: "r" }).then(
      () => null,
      (err: { message: string }) => err.message,
    );
    expect(plain).toBe("edit 1: `old` text not found in the current page");
  });

  it("a hidden page with a change waiting reads as an unknown one, and a copy's link to a hidden page is redacted", async () => {
    const f = folder(["platform"]);
    const ROTATE = "knowledge/security/rotate-db-credentials.md";
    const rotate = f.text(ROTATE);
    // A change waits on the security team's page, which the platform person can't see.
    writeFileSync(f.abs(ROTATE), rotate.replace("status: canonical", "status: draft"));
    mkdirSync(f.abs(COPIES_DIR), { recursive: true });
    writeFileSync(f.abs(`${COPIES_DIR}/rb-rotate-db-creds.md`), rotate);
    // And rb-deploy-prod's copy links to it.
    const deploy = f.text(DEPLOY);
    writeFileSync(f.abs(DEPLOY), `${deploy.replace("status: canonical", "status: draft")}\nAgent text.\n`);
    writeFileSync(f.abs(COPY), `${deploy}\nSee [the rotation runbook](../security/rotate-db-credentials.md).\n`);
    const s = f.service();
    const fail = (id: string) => s.read({ id }).then(
      () => null,
      (e: { code: string; message: string }) => ({ code: e.code, message: e.message.replace(id, "<id>") }),
    );
    expect(await fail("rb-rotate-db-creds")).toEqual(await fail("rb-no-such-page"));
    expect(await fail("rb-rotate-db-creds")).toMatchObject({ code: "not_found" });
    const r = await readPage(s, { id: "rb-deploy-prod" });
    expect(r.pending).toBe(true);
    expect(r.content).toContain("[restricted page]");
    expect(r.content).not.toContain("rotate-db-credentials");
    expect(JSON.stringify(await s.search({ query: "rotate database credentials vault" }))).not.toContain("rb-rotate-db-creds");
  });

  it("the session hook counts a page with a change waiting as its verified copy", async () => {
    const f = folder();
    const before = sessionContext(loadRepo(f.root, loadConfig(f.root), { now: NOW }), NOW);
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "x", reason: "r" });
    expect(sessionContext(loadRepo(f.root, loadConfig(f.root), { now: NOW }), NOW)).toBe(before);
    // Without its copy, the draft counts as one: the hook did read the copy.
    unlinkSync(f.abs(COPY));
    expect(sessionContext(loadRepo(f.root, loadConfig(f.root), { now: NOW }), NOW)).not.toBe(before);
  });

  it("the session hook names a listed page with a change waiting, and lint judges it the same way: by its verified copy", async () => {
    const f = folder();
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "x", reason: "r" });
    const repo = () => loadRepo(f.root, loadConfig(f.root), { now: NOW });
    const warned = () => lintRepo(repo(), NOW).diagnostics.filter((d) => d.rule === "session-pages");
    expect(sessionContext(repo(), NOW)).toContain("`rb-deploy-prod`");
    expect(warned()).toEqual([]);
    // Without its copy it's a draft: left out, and lint says so.
    unlinkSync(f.abs(COPY));
    expect(sessionContext(repo(), NOW)).not.toContain("`rb-deploy-prod`");
    expect(warned()).toEqual([
      { severity: "warning", path: ".knowledge/config.yaml", rule: "session-pages", message: "session_pages lists `rb-deploy-prod`, which the session pointer leaves out: it's a draft" },
    ]);
  });

  it("an answer from an edited copy names another snapshot; in a checkout the copy makes it dirty", async () => {
    const { s, abs, root } = await changed();
    const first = s.snapshot();
    writeFileSync(abs(COPY), readFileSync(abs(COPY), "utf8").replace("Production deploys go through Shipyard", "Production deploys go through Shipyard."));
    await readPage(s, { id: "rb-deploy-prod" });
    expect(s.snapshot().content_sha256).not.toBe(first.content_sha256);

    const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    s.reload();
    expect(s.snapshot().dirty).toBe(false);
    writeFileSync(abs(COPY), readFileSync(abs(COPY), "utf8").replace("Shipyard.", "Shipyard!"));
    s.reload();
    expect(s.snapshot().dirty).toBe(true);
  });
});

describe("a whole new text doesn't replace a waiting change its session wasn't given", () => {
  const ROLLBACK = "knowledge/runbooks/rollback-deploy.md";
  const ID = "rb-rollback-deploy";
  const WAITS = `\`${ID}\` has a change waiting for its owning team to verify, and`;
  const READ_IT = `${WAITS} a whole new \`body\` would replace it: \`read\` it with \`include_stale: true\` and write the \`body\` from its \`draft_content\`, the file's text as it is now, or use \`edits\` or \`append\`, which keep the rest of the page`;
  const NO_CONTENT = `${WAITS} a whole new \`content\` would replace it and the frontmatter, which \`read\` doesn't show in full: \`read\` it with \`include_stale: true\` and write a \`body\` (and set fields with \`frontmatter\`) from its \`draft_content\`, the file's text as it is now, or use \`edits\` or \`append\`, which keep the rest of the page`;
  const DENIED = `${WAITS} this knowledge base's policy (\`include_stale: denied\`) keeps it from agents, so a whole new text can't be written over it: use \`append\`, or \`edits\`, which keep the rest of the page, or ask someone on its owning team (platform) to rewrite it in the web app`;

  const outcome = (s: KnowledgeService, args: Record<string, unknown>) =>
    s.proposeEdit({ id: ID, reason: "r", ...args }).then(
      () => "taken" as const,
      (err: { code: string; message: string }) => ({ code: err.code, message: err.message }),
    );
  /** `rb-rollback-deploy` with FIRST CHANGE waiting on it, by the session given back. */
  async function first() {
    const f = folder();
    const s = f.service();
    await s.proposeEdit({ id: ID, append: "FIRST CHANGE", reason: "r" });
    return { ...f, s };
  }
  const deny = (f: { abs: (rel: string) => string }) => writeFileSync(f.abs(".knowledge/config.yaml"), `${readFileSync(f.abs(".knowledge/config.yaml"), "utf8")}policy:\n  include_stale: denied\n`);

  it("refuses a body written from the verified version, then takes one written from draft_content", async () => {
    const { s, text } = await first();
    const got = await readPage(s, { id: ID });
    expect(got).toMatchObject({ pending: true });
    expect(got.content).not.toContain("FIRST CHANGE");
    const before = text(ROLLBACK);
    expect(await outcome(s, { body: `${got.content}\n\nSECOND CHANGE\n` })).toEqual({ code: "invalid", message: READ_IT });
    expect(text(ROLLBACK)).toBe(before);
    const asked = await readPage(s, { id: ID, include_stale: true });
    expect(await outcome(s, { body: `${asked.draft_content}\n\nSECOND CHANGE\n` })).toBe("taken");
    expect(text(ROLLBACK)).toMatch(/FIRST CHANGE[^]*SECOND CHANGE/);
    // Neither is cited: agents are still answered from the version a person verified.
    expect(await readPage(s, { id: ID })).toMatchObject({ citable: true, pending: true, content: got.content });
  });

  it("refuses a whole new file even then: it would replace every field, and a body keeps them", async () => {
    const f = folder();
    const s = f.service();
    const whole = f.text(ROLLBACK);
    await s.proposeEdit({ id: ID, frontmatter: { title: "WAITING TITLE" }, reason: "r" });
    const got = await readPage(s, { id: ID, include_stale: true });
    expect(got.draft_frontmatter).toEqual({ title: "WAITING TITLE" });
    expect(await outcome(s, { content: `${whole.replace("status: canonical", "status: draft")}\nSECOND CHANGE\n` })).toEqual({ code: "invalid", message: NO_CONTENT });
    expect(await outcome(s, { body: `${got.draft_content}\n\nSECOND CHANGE\n` })).toBe("taken");
    expect(f.text(ROLLBACK)).toMatch(/title: "?WAITING TITLE[^]*SECOND CHANGE/);
  });

  it("refuses the session that made the change, whether it read the page before it or wrote the whole of it", async () => {
    const f = folder();
    const s = f.service();
    const { content } = await readPage(s, { id: ID });
    // The page is canonical, so nothing waits yet: taken, its verified version kept.
    expect(await outcome(s, { body: `${content}\n\nFIRST CHANGE\n` })).toBe("taken");
    expect(await outcome(s, { body: `${content}\n\nSECOND CHANGE\n` })).toEqual({ code: "invalid", message: READ_IT });
    expect(f.text(ROLLBACK)).toContain("FIRST CHANGE");
  });

  it("goes by the text last given: the verified version read again since, or the file changed since, is refused", async () => {
    const f = await first();
    const { draft_content } = await readPage(f.s, { id: ID, include_stale: true });
    await readPage(f.s, { id: ID });
    expect(await outcome(f.s, { body: `${draft_content}\n\nX\n` })).toEqual({ code: "invalid", message: READ_IT });
    await readPage(f.s, { id: ID, include_stale: true });
    await f.service().proposeEdit({ id: ID, append: "ANOTHER SESSION'S CHANGE", reason: "r" });
    expect(await outcome(f.s, { body: `${draft_content}\n\nX\n` })).toEqual({ code: "invalid", message: READ_IT });
    expect(f.text(ROLLBACK)).toContain("ANOTHER SESSION'S CHANGE");
  });

  it("refuses a server that started again until the page is read again", async () => {
    const f = await first();
    const { draft_content } = await readPage(f.s, { id: ID, include_stale: true });
    const again = f.service();
    expect(await outcome(again, { body: `${draft_content}\n\nX\n` })).toEqual({ code: "invalid", message: READ_IT });
    await readPage(again, { id: ID, include_stale: true });
    expect(await outcome(again, { body: `${draft_content}\n\nX\n` })).toBe("taken");
  });

  it("where the policy withholds the change, says what can be done, and so does an edit that misses", async () => {
    const f = await first();
    deny(f);
    const got = await readPage(f.s, { id: ID, include_stale: true });
    expect(got.draft_content).toBeUndefined();
    for (const args of [{ body: `${got.content}\n\nX\n` }, { body: `${got.content}\n\nX\n`, polish: true }, { content: "---\nid: x\n---\n" }]) expect(await outcome(f.s, args)).toEqual({ code: "invalid", message: DENIED });
    expect(await outcome(f.s, { edits: [{ old: "not on the page", new: "x" }] })).toEqual({
      code: "invalid",
      message: `edit 1: \`old\` text not found in the current page; ${WAITS} this knowledge base's policy (\`include_stale: denied\`) keeps it from agents, so its file isn't the verified version \`read\` returns: use \`append\`, or ask someone on its owning team (platform) to make the change in the web app`,
    });
    // What it names works, and keeps the change.
    expect(await outcome(f.s, { append: "APPENDED" })).toBe("taken");
    const line = got.content!.split("\n").find((l) => l.trim().length > 20 && f.text(ROLLBACK).split(l).length === 2)!;
    expect(await outcome(f.s, { edits: [{ old: line, new: "EDITED" }] })).toBe("taken");
    expect(f.text(ROLLBACK)).toMatch(/EDITED[^]*FIRST CHANGE[^]*APPENDED/);
  });

  it("holds a polish to it before the guard compares it with the file", async () => {
    const f = folder();
    const s = f.service();
    await s.proposeEdit({ id: ID, append: "Run `first-change --now`.", reason: "r" });
    const { content } = await readPage(s, { id: ID });
    expect(await outcome(s, { body: content, polish: true })).toEqual({ code: "invalid", message: READ_IT });
    const { draft_content } = await readPage(s, { id: ID, include_stale: true });
    expect(await outcome(s, { body: `${draft_content}\n\n`.replace("Run `first-change --now`.", "Now run `first-change --now`."), polish: true })).toBe("taken");
  });

  it("holds a move or an attachment with a new body to it, and writes nothing", async () => {
    const f = await first();
    const { content } = await readPage(f.s, { id: ID });
    const before = f.text(ROLLBACK);
    expect(await outcome(f.s, { body: `${content}\n\nX\n`, move_to: "runbooks/rollback.md" })).toEqual({ code: "invalid", message: READ_IT });
    const body = `${content}\n\n![x](rollback-deploy.assets/x.png)\n`;
    expect(await outcome(f.s, { body, attachments: [{ name: "x.png", data: png().toString("base64") }] })).toEqual({ code: "invalid", message: READ_IT });
    expect(f.text(ROLLBACK)).toBe(before);
    expect(existsSync(f.abs("knowledge/runbooks/rollback.md"))).toBe(false);
    expect(existsSync(f.abs("knowledge/runbooks/rollback-deploy.assets"))).toBe(false);
  });

  for (const [how, step, more] of [
    ["alone", "land", {}],
    ["with an attachment", "landMany", { attachments: [{ name: "x.png", data: png().toString("base64") }] }],
  ] as const)
    it(`refuses a body, ${how}, over a change that landed after this session's look at the page`, async () => {
      const f = folder();
      const s = f.service();
      const { content } = await readPage(s, { id: ID });
      // Another agent's write, whole, between this one's load (the page canonical, no copy) and its lock.
      const writer = s as unknown as Record<"land" | "landMany", (...args: unknown[]) => Promise<unknown>>;
      const land = writer[step].bind(s);
      let raced = 0;
      writer[step] = async (...args) => {
        if (!raced++) await f.service().proposeEdit({ id: ID, append: "FIRST CHANGE", reason: "r" });
        return land(...args);
      };
      expect(await outcome(s, { body: `${content}\n\n![x](rollback-deploy.assets/x.png)\n`, ...more })).toEqual({ code: "invalid", message: READ_IT });
      expect(raced).toBe(1);
      expect(f.text(ROLLBACK)).toContain("FIRST CHANGE");
    });

  it("a page only others can see is refused as one that isn't there", async () => {
    const f = folder(["security", "platform"]);
    await f.service().proposeEdit({ id: "rb-rotate-db-creds", append: "FIRST CHANGE", reason: "r" });
    writeFileSync(localFilePath(f.env), `name: Luke\nrepos:\n  - path: ${f.root}\n    teams: [platform]\n`);
    const s = f.service();
    const [hidden, unknown] = [await outcome(s, { id: "rb-rotate-db-creds", body: "x" }), await outcome(s, { id: "rb-no-such-page", body: "x" })] as { code: string; message: string }[];
    expect(hidden!.code).toBe("not_found");
    expect(hidden!.message.replaceAll("rb-rotate-db-creds", "ID")).toBe(unknown!.message.replaceAll("rb-no-such-page", "ID"));
  });

  it("a page that links to one the reader can't see still says so first: no whole body is taken there, read or not", async () => {
    const f = folder();
    await f.service().proposeEdit({ id: ID, append: "FIRST CHANGE", reason: "r" });
    writeFileSync(f.abs(ROLLBACK), `${f.text(ROLLBACK)}\nSee [the rotation runbook](../security/rotate-db-credentials.md).\n`);
    const s = f.service();
    for (const read of [false, true]) {
      if (read) expect((await readPage(s, { id: ID, include_stale: true })).draft_content).toContain("[restricted page]");
      expect(await outcome(s, { body: "x" })).toMatchObject({ code: "invalid", message: expect.stringMatching(/^this page links to pages you can't see .* propose specific changes with `edits` instead$/) });
    }
  });

  it("counts a change whose copy no longer stands for its page: refused until the file's text is read", async () => {
    const f = await first();
    // A person gives the page to another audience by hand: agents aren't answered from the copy now.
    writeFileSync(f.abs(ROLLBACK), f.text(ROLLBACK).replace("owner_team: platform\n", "owner_team: platform\nacl: platform\n"));
    const s = f.service();
    expect(await outcome(s, { body: "# Rolled back\n\nX\n" })).toEqual({ code: "invalid", message: READ_IT });
    const got = await readPage(s, { id: ID, include_stale: true });
    expect(got).toMatchObject({ content: expect.stringContaining("FIRST CHANGE") });
    expect(got).not.toHaveProperty("pending");
    expect(await outcome(s, { body: `${got.content}\n\nSECOND CHANGE\n` })).toBe("taken");
    expect(f.text(ROLLBACK)).toMatch(/FIRST CHANGE[^]*SECOND CHANGE/);
  });

  it("on GitHub, where a change waits in its pull request, a body is proposed over a draft whatever .knowledge/verified holds", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const page = join(acme.root, ROLLBACK);
    const canonical = readFileSync(page, "utf8");
    writeFileSync(page, canonical.replace("status: canonical", "status: draft"));
    mkdirSync(join(acme.root, COPIES_DIR), { recursive: true });
    writeFileSync(join(acme.root, COPIES_DIR, `${ID}.md`), canonical);
    const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch })), () => NOW);
    cleanups.push(() => s.close());
    expect(await outcome(s, { body: "# Roll back\n\nWritten again.\n" })).toBe("taken");
    expect(gh.violations).toEqual([]);
  });

  it("leaves the rest as it was: the web app, a draft never verified, a canonical page with an old copy beside it", async () => {
    const f = await first();
    // A person's surface: its own screens send no whole body, and a restore checks its version.
    expect(await outcome(f.service("http"), { body: "# Rolled back\n\nBy a person.\n" })).toBe("taken");
    const copy = readFileSync(f.abs(`${COPIES_DIR}/${ID}.md`), "utf8");
    // The copy gone, the file is a draft like any other.
    unlinkSync(f.abs(`${COPIES_DIR}/${ID}.md`));
    expect(await outcome(f.service(), { body: "# A draft\n\nWritten again.\n" })).toBe("taken");
    // The page canonical again, by hand, with the copy left there.
    writeFileSync(f.abs(ROLLBACK), copy);
    writeFileSync(f.abs(`${COPIES_DIR}/${ID}.md`), copy);
    expect(await outcome(f.service(), { body: "# All new\n\nText.\n" })).toBe("taken");
  });
});

describe("R2: no text an agent wrote is ever cited before a person verifies it", () => {
  /** mulberry32: the same sequence for a seed, so a failure can be run again. */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const TOKEN = /agenttoken\d+/;

  for (const seed of [1, 2, 3])
    it(`random agent writes of every form, interleaved with reads and searches (seed ${seed})`, async () => {
      const f = folder(["platform", "payments", "devex", "sre", "security"]);
      // The agent that writes, and a fresh session for each look: a session that read a team's page
      // may not write it into a broader one (taint), and these reads would taint the writer's.
      const s = f.service();
      const r = rng(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
      let n = 0;
      const token = () => `agenttoken${++n}`;
      const ids = loadRepo(f.root, loadConfig(f.root), { now: NOW }).pages.filter((p) => p.status === "canonical").map((p) => p.id);
      const counts = { writes: 0, refused: 0, citedPending: 0 };
      const refusals: string[] = [];

      /** Nothing citable an agent is given holds an agent's token: read's content and title, search's titles and snippets. */
      const check = async () => {
        const reader = f.service();
        for (const id of ids) {
          const got = await readPage(reader, { id }).catch(() => null);
          if (!got?.citable) continue;
          expect(`${got.title}\n${got.content}`, `${id} after ${n} tokens`).not.toMatch(TOKEN);
          if (got.pending) counts.citedPending++;
        }
        const found = await reader.search({ query: "deploy runbook service page team", limit: 25 });
        for (const x of found.results) if (x.citable) expect(`${x.title}\n${x.snippet}`, x.id).not.toMatch(TOKEN);
      };

      for (let step = 0; step < 25; step++) {
        const id = pick(ids);
        const repo = loadRepo(f.root, loadConfig(f.root), { now: NOW });
        const page = repo.byId.get(id);
        if (!page) continue;
        const file = f.text(page.path);
        // A line of the file that occurs once, for `edits` to replace.
        const lines = page.body.split("\n").filter((l) => l.trim().length > 8 && file.split(l).length === 2);
        const t = token();
        const stem = page.path.split("/").pop()!.replace(/\.md$/, "");
        const forms: Record<string, unknown>[] = [
          ...(lines.length ? [{ edits: [{ old: pick(lines), new: `Changed: ${t}.` }] }] : []),
          { body: `# ${t}\n\nRewritten by ${t}.\n` },
          { content: file.replace(/\n---\n/, `\n---\n# ${t}\n\n`) },
          { append: `A step from ${t}.` },
          { frontmatter: { title: `Title ${t}` } },
          { frontmatter: { description: `About ${t}` }, append: `More from ${t}.` },
          { attachments: [{ name: `image-${n}.png`, data: png().toString("base64") }], append: `![${t}](${stem}.assets/image-${n}.png)` },
          // A move's new name goes into the pages that link to it, which keep their status (a move that
          // changes only paths isn't a change to a page's text): a path, not text, so no token here.
          { move_to: `${page.path.split("/").slice(1, -1).join("/")}/moved-${n}.md`, append: `Moved by ${t}.` },
          { move_to: `${page.path.split("/").slice(1, -1).join("/")}/moved-${n}.md` },
          { frontmatter: { status: "deprecated" } },
        ];
        const ok = await s.proposeEdit({ id, reason: `by ${t}`, ...pick(forms) }).then(
          () => true,
          (e: Error) => (refusals.push(e.message), false),
        );
        if (ok) counts.writes++;
        else counts.refused++;
        await check();
      }
      // The run did what it's for: writes landed, and pages with a change waiting were cited from their copy.
      expect(counts.writes, refusals.join("\n")).toBeGreaterThan(10);
      expect(counts.citedPending).toBeGreaterThan(0);
    }, 120_000);
});

describe("a move rewrites the verified copies' links as it does the pages' (A12)", () => {
  const ROLLBACK = "knowledge/runbooks/rollback-deploy.md";
  const ROLLBACK_COPY = `${COPIES_DIR}/rb-rollback-deploy.md`;
  const TO = "knowledge/runbooks/deploy/production.md";
  /** Every link of `text` (a page at `at`), resolved. */
  const targets = (at: string, text: string) => (parsePage(at, text) as Page).links.map((l) => resolveLink(at, l));
  const fail = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: { code: string; message: string }) => ({ code: e.code, message: e.message }),
    );

  it("the moved page's copy, for its new place: each link names what it did", async () => {
    const f = folder();
    const s = f.service();
    const verified = f.text(DEPLOY);
    await s.proposeEdit({ id: "rb-deploy-prod", append: "x", reason: "r" });
    const r = (await s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })) as { status: string };
    expect(r.status).toBe("draft");
    const copy = f.text(COPY);
    expect(copy).not.toBe(verified);
    expect(targets(TO, copy)).toEqual(targets(DEPLOY, verified));
    // Agents are answered from it at the new path.
    const read = await readPage(s, { id: "rb-deploy-prod" });
    expect(read).toMatchObject({ path: TO, pending: true, citable: true });
  });

  it("a linking page's copy, whether or not its draft still links; its draft as the move leaves it", async () => {
    const f = folder();
    const s = f.service();
    const rollback = f.text(ROLLBACK);
    // An agent's change took the link out of the draft; the verified copy still has it.
    await s.proposeEdit({ id: "rb-rollback-deploy", edits: [{ old: "with [Deploy to production](deploy-production.md) once fixed", new: "once fixed" }], reason: "r" });
    const draft = f.text(ROLLBACK);
    expect(f.text(ROLLBACK_COPY)).toBe(rollback);
    await s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" });
    expect(f.text(ROLLBACK)).toBe(draft);
    const copy = f.text(ROLLBACK_COPY);
    expect(copy).toContain("[Deploy to production](deploy/production.md)");
    expect(targets(ROLLBACK, copy)).toEqual(targets(ROLLBACK, rollback).map((t) => (t === DEPLOY ? TO : t)));
  });

  it("leaves a hidden page's copy as it is, as it leaves a hidden page", async () => {
    const f = folder(["platform"]);
    const ROTATE = "knowledge/security/rotate-db-credentials.md";
    const rotate = f.text(ROTATE);
    const linked = `${rotate}\nSee [the deploy](../runbooks/deploy-production.md).\n`;
    writeFileSync(f.abs(ROTATE), linked.replace("status: canonical", "status: draft"));
    mkdirSync(f.abs(COPIES_DIR), { recursive: true });
    writeFileSync(f.abs(`${COPIES_DIR}/rb-rotate-db-creds.md`), linked);
    await f.service().proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" });
    expect(f.text(`${COPIES_DIR}/rb-rotate-db-creds.md`)).toBe(linked);
    expect(f.text(ROTATE)).toBe(linked.replace("status: canonical", "status: draft"));
  });

  it("refuses a move a copy's link can't follow, and writes nothing", async () => {
    const f = folder();
    const page = (id: string, status: string, body: string) =>
      `---\ntitle: ${id}\nid: ${id}\ntype: runbook\nstatus: ${status}\nowner_team: platform\nlast_verified: 2026-10-15\nreview_every: 90d\n---\n# ${id}\n\n${body}`;
    writeFileSync(f.abs("knowledge/runbooks/odd#name.md"), page("rb-odd", "canonical", "Odd.\n"));
    writeFileSync(f.abs("knowledge/runbooks/links-odd.md"), page("rb-links-odd", "draft", "No link now.\n"));
    mkdirSync(f.abs(COPIES_DIR), { recursive: true });
    writeFileSync(f.abs(`${COPIES_DIR}/rb-links-odd.md`), page("rb-links-odd", "canonical", "[odd](odd%23name.md)\n"));
    const before = f.text(`${COPIES_DIR}/rb-links-odd.md`);
    expect(await fail(f.service().proposeEdit({ id: "rb-odd", move_to: "runbooks/odd.md", reason: "r" }))).toEqual({
      code: "invalid",
      message: "a link in `rb-links-odd`'s verified version (`odd%23name.md`) can't be rewritten to follow the move: change it first, or move the page by hand",
    });
    expect(existsSync(f.abs("knowledge/runbooks/odd#name.md"))).toBe(true);
    expect(f.text(`${COPIES_DIR}/rb-links-odd.md`)).toBe(before);
  });

  it("refuses a move when a copy appeared, changed or went after the load it was built from", async () => {
    const changes: [string, (f: ReturnType<typeof folder>) => void][] = [
      // A second writer made rb-rollback-deploy's copy while the mover waited for the lock.
      ["appeared", (f) => writeFileSync(f.abs(ROLLBACK_COPY), f.text(ROLLBACK).replace("status: draft", "status: canonical"))],
      ["changed", (f) => writeFileSync(f.abs(COPY), `${f.text(COPY)}\nEdited.\n`)],
      ["went", (f) => unlinkSync(f.abs(COPY))],
    ];
    for (const [name, change] of changes) {
      const f = folder();
      const s = f.service();
      await s.proposeEdit({ id: "rb-deploy-prod", append: "x", reason: "r" });
      writeFileSync(f.abs(ROLLBACK), f.text(ROLLBACK).replace("status: canonical", "status: draft"));
      await s.read({ id: "rb-rollback-deploy" }); // the load the move is built from
      const before = f.text(DEPLOY);
      s.beforeBuild = () => change(f);
      expect(await fail(s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })), name).toEqual({
        code: "unavailable",
        message: changedOnDisk("rb-deploy-prod"),
      });
      expect(f.text(DEPLOY), name).toBe(before);
      // Tried again, from a load that has it, the move goes through.
      s.beforeBuild = null;
      expect(await fail(s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" })), name).toBeNull();
      if (name === "appeared") expect(f.text(ROLLBACK_COPY)).toContain("(deploy/production.md)");
    }
  });

  it("refuses a move from a load that served no copy for a change it saw, then moves from the next", async () => {
    const f = folder();
    const loader = new RepoLoader(f.root, { now: () => NOW });
    cleanups.push(() => loader.close());
    const s = new KnowledgeService(f.root, IdentityProvider.fromEnv(loadConfig(f.root), f.env, {}, f.root), () => NOW, loader);
    cleanups.push(() => s.close());
    await s.proposeEdit({ id: "rb-rollback-deploy", edits: [{ old: "with [Deploy to production](deploy-production.md) once fixed", new: "once fixed" }], reason: "r" });
    // Every load sees a page change while it reads, until the bound keeps the closed one.
    const other = "knowledge/runbooks/hotfix-branch.md";
    let n = 0;
    loader.afterPages = () => writeFileSync(f.abs(other), `${f.text(other)}\nEdit ${++n}.\n`);
    for (let i = 0; i < 4; i++) loader.current();
    loader.afterPages = null;
    expect(loader.current().repo.copiesUnsettled).toBe(true);
    const before = f.text(DEPLOY);
    expect(await fail(s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }))).toEqual({ code: "unavailable", message: changedOnDisk("rb-deploy-prod") });
    expect(f.text(DEPLOY)).toBe(before);
    // The next change loads a settled one, and the move rewrites the copy whose draft doesn't link.
    writeFileSync(f.abs(other), `${f.text(other)}\nSettled.\n`);
    s.reload();
    expect(loader.current().repo.copiesUnsettled).toBeUndefined();
    expect(await fail(s.proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }))).toBeNull();
    expect(f.text(ROLLBACK_COPY)).toContain("(deploy/production.md)");
  });

  it("counts the copies a move rewrites toward the most files one change may write", async () => {
    const f = folder();
    const page = (id: string, status: string) =>
      `---\ntitle: ${id}\nid: ${id}\ntype: runbook\nstatus: ${status}\nowner_team: platform\nlast_verified: 2026-10-15\nreview_every: 90d\n---\n# ${id}\n\nSee [deploy](deploy-production.md).\n`;
    mkdirSync(f.abs(COPIES_DIR), { recursive: true });
    // Ten linking pages, each a draft with its copy: 17 files without the copies, within the bound; 27 with them.
    for (let i = 0; i < 10; i++) {
      writeFileSync(f.abs(`knowledge/runbooks/linker-${i}.md`), page(`rb-linker-${i}`, "draft"));
      writeFileSync(f.abs(`${COPIES_DIR}/rb-linker-${i}.md`), page(`rb-linker-${i}`, "canonical"));
    }
    expect(await fail(f.service().proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }))).toEqual({
      code: "invalid",
      message: "this move would change 27 files, and a Docsworth PR changes at most 20: move it by hand",
    });
  });

  it("a stop at any point of a move leaves no copy read from the wrong place", async () => {
    const f = folder(["devex"]);
    const page = (id: string, status: string, body: string) =>
      `---\ntitle: ${id}\nid: ${id}\ntype: guide\nstatus: ${status}\nowner_team: devex\nlast_verified: 2026-10-15\nreview_every: 90d\n---\n# ${id}\n\n${body}`;
    // From knowledge/one/two/page.md, `target.md` is the target; moved up to knowledge/one/page.md it's
    // `two/target.md`, which read from the old place would name the decoy.
    mkdirSync(f.abs("knowledge/one/two/two"), { recursive: true });
    writeFileSync(f.abs("knowledge/one/two/target.md"), page("nested-target", "canonical", "Target.\n"));
    writeFileSync(f.abs("knowledge/one/two/two/target.md"), page("nested-decoy", "canonical", "Decoy.\n"));
    writeFileSync(f.abs("knowledge/one/two/page.md"), page("nested-page", "canonical", "See [the target](target.md).\n"));
    const s = f.service();
    await s.proposeEdit({ id: "nested-page", append: "x", reason: "r" });
    const points: string[] = [];
    s.folderWritten = (path) => {
      points.push(path);
      const repo = loadRepo(f.root, loadConfig(f.root), { now: NOW });
      const p = repo.byId.get("nested-page");
      if (!p) return; // between the old file's removal and the new one's write
      const served_ = served(repo, p);
      if (served_ !== p) expect(served_.links.map((l) => resolveLink(served_.path, l)), `at ${path}`).toEqual(["knowledge/one/two/target.md"]);
    };
    await s.proposeEdit({ id: "nested-page", move_to: "one/page.md", reason: "r" });
    // The copy was taken away first and written back last.
    expect(points[0]).toBe(`${COPIES_DIR}/nested-page.md`);
    expect(points.at(-1)).toBe(`${COPIES_DIR}/nested-page.md`);
    const repo = loadRepo(f.root, loadConfig(f.root), { now: NOW });
    const after = served(repo, repo.byId.get("nested-page")!);
    expect(after.path).toBe("knowledge/one/page.md");
    expect(after.links.map((l) => resolveLink(after.path, l))).toEqual(["knowledge/one/two/target.md"]);
  });
});

describe("verify accepts the change and removes the copy (A9, A11, A14)", () => {
  /** rb-deploy-prod changed by an agent (its copy kept), and the web app's session for its person. */
  async function waitingChange() {
    const f = folder();
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    const web = f.service("http");
    return { ...f, web };
  }
  const version = async (web: KnowledgeService) => ((await web.uiPage({ id: "rb-deploy-prod" })) as { version: string }).version;

  it("in the web app, at the version shown: the change canonical, the copy gone, in one write", async () => {
    const { web, abs, text, service } = await waitingChange();
    const r = await web.verify({ id: "rb-deploy-prod", version: await version(web) });
    expect(r).toMatchObject({ applied: true, status: "canonical", last_verified: "2026-11-02" });
    expect(text(DEPLOY)).toContain("status: canonical");
    expect(existsSync(abs(COPY))).toBe(false);
    // Agents now get the change, citable, with nothing pending.
    const read = await readPage(service(), { id: "rb-deploy-prod" });
    expect(read).toMatchObject({ citable: true, status: "canonical" });
    expect(read).not.toHaveProperty("pending");
    expect(read.content).toContain("One more step.");
  });

  it("refused at a version it wasn't shown: both files as they were", async () => {
    const { web, bytes } = await waitingChange();
    const [page, copy] = [bytes(DEPLOY), bytes(COPY)];
    const e = await web.verify({ id: "rb-deploy-prod", version: "0".repeat(40) }).then(
      () => null,
      (err: { code: string }) => err.code,
    );
    expect(e).toBe("unavailable");
    expect(bytes(DEPLOY).equals(page)).toBe(true);
    expect(bytes(COPY).equals(copy)).toBe(true);
  });

  it("removes a copy left beside a page already verified today, and still says it was unchanged", async () => {
    const f = folder();
    writeFileSync(f.abs(DEPLOY), f.text(DEPLOY).replace("last_verified: 2026-10-15", "last_verified: 2026-11-02"));
    mkdirSync(f.abs(COPIES_DIR));
    writeFileSync(f.abs(COPY), "left over\n");
    const web = f.service("http");
    const r = await web.verify({ id: "rb-deploy-prod", version: await version(web) });
    expect(r).toMatchObject({ applied: true, status: "canonical", unchanged: true });
    expect(existsSync(f.abs(COPY))).toBe(false);
  });

  describe("docsworth verify", { timeout: 120_000 }, () => {
    const cli = (f: { env: NodeJS.ProcessEnv }, ...args: string[]) => {
      const r = spawnSync("npx", ["tsx", "src/cli.ts", "--as-of", "2026-11-02", ...args], { encoding: "utf8", env: f.env });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };

    it("says it accepts the change unseen and removes the copy; a dry run says so and removes nothing", async () => {
      const f = await waitingChange();
      const dry = cli(f, "verify", "--dry-run", "--dir", f.root, f.abs(DEPLOY));
      expect(dry.status, dry.err).toBe(0);
      expect(dry.out).toContain(`accepted ${DEPLOY}: a change made since 2026-10-15, verified unseen`);
      expect(existsSync(f.abs(COPY))).toBe(true);
      const r = cli(f, "verify", "--dir", f.root, f.abs(DEPLOY));
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain(`accepted ${DEPLOY}: a change made since 2026-10-15, verified unseen`);
      expect(existsSync(f.abs(COPY))).toBe(false);
      expect(f.text(DEPLOY)).toContain("status: canonical");
      expect(f.text(DEPLOY)).toContain("One more step.");
    });

    it("removes a page's leftover copy, saying so, whether or not the page was rewritten", async () => {
      const f = folder();
      writeFileSync(f.abs(DEPLOY), f.text(DEPLOY).replace("last_verified: 2026-10-15", "last_verified: 2026-11-02"));
      mkdirSync(f.abs(COPIES_DIR));
      writeFileSync(f.abs(COPY), "left over\n");
      const dry = cli(f, "verify", "--dry-run", "--dir", f.root, f.abs(DEPLOY));
      expect(dry.out).toContain(`removed ${DEPLOY}'s leftover verified copy`);
      expect(existsSync(f.abs(COPY))).toBe(true);
      const r = cli(f, "verify", "--dir", f.root, f.abs(DEPLOY));
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain("(1 already verified today, 0 left)");
      expect(r.out).toContain(`removed ${DEPLOY}'s leftover verified copy`);
      expect(existsSync(f.abs(COPY))).toBe(false);
    });

    it("removes nothing while another write holds the folder's lock", async () => {
      const f = await waitingChange();
      writeFileSync(f.abs(".knowledge/write.lock"), JSON.stringify({ pid: 1, host: "elsewhere.example", at: "2026-12-13T00:00:00Z", token: "t" }));
      const r = cli(f, "verify", "--dir", f.root, f.abs(DEPLOY));
      expect(r.status).not.toBe(0);
      expect(r.err).toContain("this folder's lock is held");
      expect(existsSync(f.abs(COPY))).toBe(true);
    });

    it("in GitHub mode leaves .knowledge/verified alone: no copies there", async () => {
      const f = folder();
      writeFileSync(f.abs(".knowledge/config.yaml"), f.text(".knowledge/config.yaml").replace("# repo: acme/knowledge", "repo: acme/knowledge"));
      writeFileSync(f.abs(DEPLOY), f.text(DEPLOY).replace("status: canonical", "status: draft"));
      mkdirSync(f.abs(COPIES_DIR));
      writeFileSync(f.abs(COPY), "a file of the checkout's\n");
      const r = cli(f, "verify", "--dir", f.root, f.abs(DEPLOY));
      expect(r.status, r.err).toBe(0);
      expect(r.out).not.toContain("accepted");
      expect(r.out).not.toContain("removed");
      expect(f.text(COPY)).toBe("a file of the checkout's\n");
    });

    it("removes nothing outside the folder through a linked .knowledge/verified", async () => {
      const f = await waitingChange();
      renameSync(f.abs(COPIES_DIR), f.abs("elsewhere"));
      symlinkSync(f.abs("elsewhere"), f.abs(COPIES_DIR));
      const r = cli(f, "verify", "--dir", f.root, f.abs(DEPLOY));
      expect(r.status, r.err).toBe(0);
      expect(r.out).not.toContain("accepted");
      expect(existsSync(f.abs("elsewhere/rb-deploy-prod.md"))).toBe(true);
    });
  });

  it("lint warns of each copy no page is answered from, and of none that is", () => {
    const f = folder();
    mkdirSync(f.abs(COPIES_DIR));
    const deploy = f.text(DEPLOY);
    writeFileSync(f.abs(COPY), deploy); // beside a canonical page
    writeFileSync(f.abs(`${COPIES_DIR}/rb-gone.md`), deploy.replace("id: rb-deploy-prod", "id: rb-gone"));
    writeFileSync(f.abs(`${COPIES_DIR}/notes.txt`), "x");
    const lint = () =>
      lintRepo(loadRepo(f.root, loadConfig(f.root), { now: NOW }), NOW)
        .diagnostics.filter((d) => d.rule === "verified-copy-orphan")
        .map((d) => `${d.path}: ${d.message}`);
    expect(lint()).toEqual([
      `${COPIES_DIR}/notes.txt: a verified copy agents aren't answered from: isn't named for a page id`,
      `${COPIES_DIR}/rb-deploy-prod.md: a verified copy agents aren't answered from: its page \`rb-deploy-prod\` isn't a draft`,
      `${COPIES_DIR}/rb-gone.md: a verified copy agents aren't answered from: names no page`,
    ]);
    // Served, it's no orphan.
    writeFileSync(f.abs(DEPLOY), deploy.replace("status: canonical", "status: draft"));
    expect(lint()).toEqual([`${COPIES_DIR}/notes.txt: a verified copy agents aren't answered from: isn't named for a page id`, `${COPIES_DIR}/rb-gone.md: a verified copy agents aren't answered from: names no page`]);
  });

  it("tells agents in local mode, and only there, that a changed page's verified version is cited until a person verifies the change", () => {
    for (const text of [LOCAL_INSTRUCTIONS, LOCAL_WRITE_TOOLS.propose_edit.description]) {
      expect(text).toContain("docsworth verify");
      expect(text).toContain("`pending`");
      expect(text).not.toContain("becomes a draft, which isn't cited");
    }
    expect(INSTRUCTIONS).not.toContain("pending");
  });
});

describe("Codex's branch review", () => {
  it("the local polish prompt works from the file's text where a change waits; GitHub's is as it was", async () => {
    const f = folder();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(f.service()).connect(serverSide);
    const client = new Client({ name: "local-pending-test", version: "0" });
    await client.connect(clientSide);
    cleanups.push(() => void client.close());
    const got = await client.getPrompt({ name: "polish", arguments: { id: "rb-deploy-prod" } });
    const text = (got.messages[0]!.content as { text: string }).text;
    expect(text).toContain("If `read` marks the page `pending`, work from its `draft_content` instead");
    // GitHub mode's prompt has no such step: a page there is the default branch's.
    expect(polishPrompt("rb-deploy-prod")).not.toContain("draft_content");
    expect(text).not.toBe(polishPrompt("rb-deploy-prod"));
  });

  it("verifies in the web app a page whose id is too long for a copy: it can't have one to remove", async () => {
    const f = folder();
    const id = "a".repeat(253);
    const path = "knowledge/runbooks/long.md";
    writeFileSync(f.abs(path), f.text(DEPLOY).replace("id: rb-deploy-prod", `id: ${id}`).replace("supersedes: [rb-deploy-legacy]\n", "").replace("status: canonical", "status: draft"));
    const web = f.service("http");
    const version = ((await web.uiPage({ id })) as { version: string }).version;
    expect(await web.verify({ id, version })).toMatchObject({ applied: true, status: "canonical" });
    expect(f.text(path)).toContain("status: canonical");
  });
});

// PR 2: the web app's view of a waiting change, and Discard (A10).
type Side = { title: string; body: string; fields: Record<string, unknown> };
type Waiting = { last_verified: string; version: string; change: { before: Side; after: Side }; sources_changed: boolean };
type UiPageAnswer = { version: string; content: string; status: string; verified?: Waiting };

describe("the web app sees the change waiting on a page (ui_page's `verified`)", () => {
  it("gives the verified version and the file as a history's change shows them, with the copy's version", async () => {
    const f = folder();
    const before = f.bytes(DEPLOY);
    await f.service().proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], reason: "r" });
    const page = (await f.service("http").uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer;
    // The page itself is still the file, as before.
    expect(page.status).toBe("draft");
    expect(page.content).toContain("for at least 45 minutes");
    expect(page.verified).toMatchObject({ last_verified: "2026-10-15", version: gitBlobSha(before), sources_changed: false });
    const { before: was, after: now } = page.verified!.change;
    expect(was.body).toContain("for at least 30 minutes");
    expect(now.body).toBe(page.content);
    expect(was.fields).toMatchObject({ status: "canonical", last_verified: "2026-10-15", review_every: "90d", supersedes: ["rb-deploy-legacy"], sources: 0 });
    expect(now.fields).toMatchObject({ status: "draft", last_verified: "2026-10-15" });
  });

  it("says agents don't cite the verified version once it's past its review date, and why", async () => {
    const f = folder();
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    writeFileSync(f.abs(COPY), f.text(COPY).replace("last_verified: 2026-10-15", "last_verified: 2026-01-02"));
    const v = ((await f.service("http").uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer).verified as Waiting & { citable: boolean; gate_reason?: string };
    expect(v).toMatchObject({ last_verified: "2026-01-02", citable: false, gate_reason: "past review date (due 2026-04-02), owned by platform" });
    const fresh = ((await folderWithChange()).verified) as Waiting & { citable: boolean; gate_reason?: string };
    expect(fresh.citable).toBe(true);
    expect(fresh).not.toHaveProperty("gate_reason");
  });

  async function folderWithChange() {
    const f = folder();
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    return (await f.service("http").uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer;
  }

  it("has none for a page with no change waiting, nor for one whose copy isn't served", async () => {
    const f = folder();
    expect(await f.service("http").uiPage({ id: "rb-deploy-prod" })).not.toHaveProperty("verified");
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    writeFileSync(f.abs(COPY), f.text(COPY).replace("status: canonical", "status: draft"));
    expect(await f.service("http").uiPage({ id: "rb-deploy-prod" })).not.toHaveProperty("verified");
  });

  it("shows a change to the frontmatter alone as one", async () => {
    const f = folder();
    await f.service().proposeEdit({ id: "rb-deploy-prod", frontmatter: { review_every: "30d" }, reason: "r" });
    const { change } = ((await f.service("http").uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer).verified!;
    expect(change.before.body).toBe(change.after.body);
    expect([change.before.fields.review_every, change.after.fields.review_every]).toEqual(["90d", "30d"]);
  });

  it("says a source pin moved where the count is the same", async () => {
    const f = folder();
    const verified = f.text(DEPLOY);
    const draft = verified.replace("status: canonical", "status: draft").replace("for at least 30 minutes", "for at least 45 minutes");
    const pinned = (text: string, commit: string) => text.replace("description: Ship", `sources:\n  - repo: acme/shipyard\n    path: deploy.yaml\n    commit: ${commit}\ndescription: Ship`);
    mkdirSync(f.abs(COPIES_DIR), { recursive: true });
    writeFileSync(f.abs(COPY), pinned(verified, "a".repeat(40)));
    writeFileSync(f.abs(DEPLOY), pinned(draft, "b".repeat(40)));
    const web = f.service("http");
    const v = ((await web.uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer).verified!;
    expect([v.change.before.fields.sources, v.change.after.fields.sources]).toEqual([1, 1]);
    expect(v.sources_changed).toBe(true);
    // The same pins both sides: nothing moved. (A new session: the rewrite is the same size, and may
    // fall in the same millisecond as the last, which a load's stamp can't tell apart.)
    writeFileSync(f.abs(DEPLOY), pinned(draft, "a".repeat(40)));
    expect(((await f.service("http").uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer).verified!.sources_changed).toBe(false);
  });

  it("redacts the verified version for the reader, and taints the tab with what it names, as a history's side does", async () => {
    const link = "See [rotation](../security/rotate-db-credentials.md) first.";
    const named = (text: string) => text.replace("description: Ship a service to production with Shipyard and an Argo canary.", `description: ${link}`);
    // Platform alone: the security page's link is the placeholder.
    const f = folder();
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    writeFileSync(f.abs(COPY), named(f.text(COPY)));
    const shown = ((await f.service("http").uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer).verified!.change.before.fields.description as string;
    expect(shown).toContain("[restricted page]");
    expect(shown).not.toContain("rotate-db-credentials");
    // On security too: the link shows, and the tab is tainted with security, so it writes no internal page.
    const g = folder(["platform", "security"]);
    await g.service().proposeEdit({ id: "rb-deploy-prod", append: "One more step.", reason: "r" });
    writeFileSync(g.abs(COPY), named(g.text(COPY)));
    const web = g.service("http");
    const seen = ((await web.uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer).verified!.change.before.fields.description as string;
    expect(seen).toContain("rotate-db-credentials");
    expect(await refusal(web.proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" }))).toEqual({
      code: "forbidden",
      message: "this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)",
    });
    // The file alone names no security page: a tab shown no verified version isn't tainted.
    const h = folder(["platform", "security"]);
    const plain = h.service("http");
    await plain.uiPage({ id: "rb-deploy-prod" });
    expect(await plain.proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" })).toMatchObject({ applied: true });
  });
});

describe("Discard puts the verified version back (A10)", () => {
  /** rb-deploy-prod changed by an agent, its copy kept; the web app's session, and the versions it was shown. */
  async function shown(teams?: string[], args: Record<string, unknown> = { append: "One more step." }) {
    const f = folder(teams);
    const verified = f.bytes(DEPLOY);
    await f.service().proposeEdit({ id: "rb-deploy-prod", reason: "r", ...args });
    const web = f.service("http");
    const page = (await web.uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer;
    return { ...f, web, verified, version: page.version, verified_version: page.verified?.version ?? "" };
  }
  const unchanged = (f: { bytes: (rel: string) => Buffer }) => {
    const [page, copy] = [f.bytes(DEPLOY), f.bytes(COPY)];
    return () => {
      expect(f.bytes(DEPLOY).equals(page)).toBe(true);
      expect(f.bytes(COPY).equals(copy)).toBe(true);
    };
  };
  const CHANGED = "`rb-deploy-prod` changed since you opened it; reload it and look at the change again before discarding it";

  it("at the versions shown: the verified bytes are the page again and the copy is gone, in one write", async () => {
    const f = await shown();
    const r = await f.web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: f.verified_version });
    expect(r).toMatchObject({ id: "rb-deploy-prod", path: DEPLOY, applied: true, status: "canonical", last_verified: "2026-10-15" });
    expect(f.bytes(DEPLOY).equals(f.verified)).toBe(true);
    expect(existsSync(f.abs(COPY))).toBe(false);
    // Agents are answered from the file again, citable, nothing pending; the web app sees no change waiting.
    const read = await readPage(f.service(), { id: "rb-deploy-prod" });
    expect(read).toMatchObject({ citable: true, status: "canonical" });
    expect(read).not.toHaveProperty("pending");
    expect(read.content).not.toContain("One more step.");
    expect(await f.service("http").uiPage({ id: "rb-deploy-prod" })).not.toHaveProperty("verified");
  });

  it("leaves the files a change attached in the page's .assets/", async () => {
    const f = await shown(undefined, { attachments: [{ name: "flow.png", data: png().toString("base64") }], append: "![The flow](deploy-production.assets/flow.png)" });
    const asset = "knowledge/runbooks/deploy-production.assets/flow.png";
    expect(existsSync(f.abs(asset))).toBe(true);
    // An attachment is part of the page's version, as verify takes it.
    await f.web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: f.verified_version });
    expect(f.bytes(DEPLOY).equals(f.verified)).toBe(true);
    expect(existsSync(f.abs(asset))).toBe(true);
  });

  it("refuses when the page changed since it was shown: both files as they were", async () => {
    const f = await shown();
    await f.service().proposeEdit({ id: "rb-deploy-prod", append: "And another.", reason: "r" });
    const same = unchanged(f);
    expect(await refusal(f.web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: f.verified_version }))).toEqual({ code: "unavailable", message: CHANGED });
    same();
  });

  it("refuses when the verified copy changed since it was shown: both files as they were", async () => {
    const f = await shown();
    writeFileSync(f.abs(COPY), f.text(COPY).replace("for at least 30 minutes", "for at least 20 minutes"));
    const same = unchanged(f);
    expect(await refusal(f.web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: f.verified_version }))).toEqual({ code: "unavailable", message: CHANGED });
    same();
  });

  it("refuses a copy agents aren't answered from, even at its version", async () => {
    const f = await shown();
    writeFileSync(f.abs(COPY), f.text(COPY).replace("status: canonical", "status: draft"));
    const same = unchanged(f);
    expect(await refusal(f.web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: gitBlobSha(f.bytes(COPY)) }))).toEqual({
      code: "invalid",
      message: "`rb-deploy-prod` has no change waiting for its owners: its verified copy is one agents aren't answered from: isn't canonical",
    });
    same();
  });

  it("refuses a canonical page with a copy left beside it, even at both versions", async () => {
    const f = folder();
    mkdirSync(f.abs(COPIES_DIR), { recursive: true });
    writeFileSync(f.abs(COPY), f.text(DEPLOY).replace("for at least 30 minutes", "for at least 10 minutes"));
    const web = f.service("http");
    const { version } = (await web.uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer;
    const same = unchanged(f);
    expect(await refusal(web.discard({ id: "rb-deploy-prod", version, verified_version: gitBlobSha(f.bytes(COPY)) }))).toEqual({
      code: "invalid",
      message: "`rb-deploy-prod` has no change waiting for its owners: its verified copy is one agents aren't answered from: its page `rb-deploy-prod` isn't a draft",
    });
    same();
  });

  it("is off where the policy turns writes off, as verify is", async () => {
    const f = await shown();
    writeFileSync(f.abs(".knowledge/config.yaml"), `${f.text(".knowledge/config.yaml")}policy:\n  writes: disabled\n`);
    const web = f.service("http");
    const same = unchanged(f);
    const [verify, discard] = [
      await refusal(web.verify({ id: "rb-deploy-prod", version: f.version })),
      await refusal(web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: f.verified_version })),
    ];
    expect(discard).toEqual({ code: "forbidden", message: "writes are disabled by policy (policy.writes in .knowledge/config.yaml)" });
    expect(verify).toEqual(discard);
    same();
  });

  it("refuses a page with no change waiting", async () => {
    const f = folder();
    const web = f.service("http");
    const { version } = (await web.uiPage({ id: "rb-deploy-prod" })) as UiPageAnswer;
    const page = f.bytes(DEPLOY);
    expect(await refusal(web.discard({ id: "rb-deploy-prod", version, verified_version: "0".repeat(40) }))).toEqual({
      code: "invalid",
      message: "`rb-deploy-prod` has no change waiting for its owners: it has no verified copy",
    });
    expect(f.bytes(DEPLOY).equals(page)).toBe(true);
  });

  it("needs the owning team, as verify does", async () => {
    const f = await shown(["security"]);
    const same = unchanged(f);
    expect(await refusal(f.web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: gitBlobSha(f.bytes(COPY)) }))).toEqual({
      code: "forbidden",
      message: `only members of @acme/platform can discard a change to \`rb-deploy-prod\`: add platform to this folder's teams in ${localFilePath(f.env)}`,
    });
    same();
  });

  it("reads a hidden page's id as an unknown one", async () => {
    const f = folder();
    const web = f.service("http");
    const args = { version: "0".repeat(40), verified_version: "0".repeat(40) };
    expect(await refusal(web.discard({ id: "rb-rotate-db-creds", ...args }))).toEqual({ code: "not_found", message: "no page with id `rb-rotate-db-creds`" });
    expect(await refusal(web.discard({ id: "rb-no-such-page", ...args }))).toEqual({ code: "not_found", message: "no page with id `rb-no-such-page`" });
  });

  it("removes only the copy it was shown: another copy refuses the write, which puts the page back", async () => {
    // The lander's own check, past the service's (which reads the copy under the same lock first).
    const f = await shown();
    // Refused before anything is written: no file written and put back.
    const written: string[] = [];
    const lander = new FolderLander(f.root, loadConfig(f.root), "Luke", () => {}, (path) => written.push(path));
    const same = unchanged(f);
    const e = await refusal(
      lander.landFile({
        verb: "discard",
        pageId: "rb-deploy-prod",
        path: DEPLOY,
        transform: () => f.verified.toString("utf8"),
        copies: () => [{ id: "rb-deploy-prod", remove: true, expect: "0".repeat(40) }],
        commitMessage: "m",
        title: "",
        body: "",
      }),
    );
    expect(e.message).toBe(changedOnDisk("rb-deploy-prod"));
    expect(written).toEqual([]);
    same();
  });

  it("removes only the copy it wrote over the page: one changed while the write ran refuses it, and the page is put back", async () => {
    const f = await shown();
    const outside = f.text(COPY).replace("for at least 30 minutes", "for at least 20 minutes");
    // Another program, after the page's write and before the copy's removal.
    f.web.folderWritten = (path) => {
      if (path === DEPLOY) writeFileSync(f.abs(COPY), outside);
    };
    const page = f.bytes(DEPLOY);
    expect(await refusal(f.web.discard({ id: "rb-deploy-prod", version: f.version, verified_version: f.verified_version }))).toEqual({
      code: "unavailable",
      message: changedOnDisk("rb-deploy-prod"),
    });
    expect(f.bytes(DEPLOY).equals(page)).toBe(true);
    expect(f.text(COPY)).toBe(outside);
  });

  it("is refused in GitHub mode, where a change waits in its pull request", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
    const web = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch })), () => NOW);
    web.surface = "http";
    cleanups.push(() => web.close());
    expect(await refusal(web.discard({ id: "rb-deploy-prod", version: "0".repeat(40), verified_version: "0".repeat(40) }))).toEqual({
      code: "invalid",
      message: "discard is local mode's: on GitHub, a change waits in its pull request, which its owners close",
    });
    expect(gh.violations).toEqual([]);
  });

  it("is the web app's in local mode alone: listed there, as a write the policy allows; not on stdio, nor in GitHub mode", async () => {
    const f = folder();
    const names = async (surface: "stdio" | "http") => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createMcpServer(f.service(surface), { surface }).connect(serverSide);
      const client = new Client({ name: "discard-test", version: "0" });
      await client.connect(clientSide);
      cleanups.push(() => void client.close());
      return (await client.listTools()).tools.map((t) => t.name);
    };
    expect(await names("http")).toContain("ui_discard");
    expect(await names("stdio")).not.toContain("ui_discard");
    // GitHub mode's web app: its tools as they were.
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
    const github = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch })), () => NOW);
    cleanups.push(() => github.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(github, { surface: "http" }).connect(serverSide);
    const client = new Client({ name: "discard-test", version: "0" });
    await client.connect(clientSide);
    cleanups.push(() => void client.close());
    const listed = (await client.listTools()).tools.map((t) => t.name);
    expect(listed).toContain("ui_page");
    expect(listed).not.toContain("ui_discard");
    expect(await f.service("http").uiCapabilities()).toMatchObject({ mode: "local", write_tools: ["draft_page", "propose_edit", "report_problem", "ui_comment", "ui_discard", "ui_followed", "ui_move_folder", "ui_restore", "verify"] });
  });
});
