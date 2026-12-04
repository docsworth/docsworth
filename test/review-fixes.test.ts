import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactLinks } from "../src/core/acl.js";
import { patternToRegex, parseCodeowners, resolveTeamOwner } from "../src/core/codeowners.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { extractLinks } from "../src/core/repo.js";
import { Worker } from "node:worker_threads";
import { KnowledgeService, RepoLoader, WATCH_SWEEP_MS } from "../src/core/service.js";
import { INDEX, makeRepo, NOW, page, fixedIdentity, untilReported, WATCH_EVENT_MS, WATCH_START_MS } from "./helpers.js";

// Regression tests for findings from the cross-model review of the core diff.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));
function repoWithHidden(body: string) {
  const repo = makeRepo({
    ...INDEX,
    "knowledge/ops.md": page({ id: "ops", title: "Ops notes" }, body),
    "knowledge/sec/hsm.md": page({ id: "hsm", title: "HSM key ceremony", acl: "security" }),
    "knowledge/pub.md": page({ id: "pub", title: "Public page" }),
  });
  cleanups.push(repo.cleanup);
  return repo;
}

describe("link redaction covers every Markdown link form", () => {
  it.each([
    ["inline", "[HSM key ceremony](sec/hsm.md)"],
    ["image", "![HSM key ceremony](sec/hsm.md)"],
    ["angle destination", "[HSM key ceremony](<sec/hsm.md>)"],
    ["query string", "[HSM key ceremony](sec/hsm.md?view=1)"],
    ["fragment", "[HSM key ceremony](sec/hsm.md#steps)"],
    ["title", '[HSM key ceremony](sec/hsm.md "the ceremony")'],
    ["root-relative", "[HSM key ceremony](/knowledge/sec/hsm.md)"],
    ["percent-encoded", "[HSM key ceremony](sec/%68sm.md)"],
    ["reference", "[HSM key ceremony][h]", "[h]: sec/hsm.md"],
    ["collapsed reference", "[HSM key ceremony][]", "[HSM key ceremony]: sec/hsm.md"],
    ["shortcut reference", "See [HSM key ceremony].", '[HSM key ceremony]: <sec/hsm.md> "t"'],
    ["HTML anchor", '<a href="sec/hsm.md">HSM key ceremony</a>'],
  ])("%s", (_name, link, definition = "") => {
    // Reference definitions must sit on their own line, after the prose that uses them.
    const repo = repoWithHidden(`Intro ${link} outro, and [public](pub.md).\n\n${definition}\n`);
    const out = redactLinks(repo.byId.get("ops")!.body, "knowledge/ops.md", repo, LOCAL_IDENTITY);
    expect(out).not.toMatch(/HSM|hsm|sec\//);
    expect(out).toContain("[restricted page]");
    expect(out).toContain("[public](pub.md)");
  });

  it("leaves links to visible pages alone for the team that can see them", () => {
    const repo = repoWithHidden("[HSM key ceremony][h]\n\n[h]: sec/hsm.md\n");
    const out = redactLinks(repo.byId.get("ops")!.body, "knowledge/ops.md", repo, { ...LOCAL_IDENTITY, teams: new Set(["security"]) });
    expect(out).toContain("[h]: sec/hsm.md");
  });

  it("lint sees reference, angle and query links too", () => {
    expect(extractLinks("[a](<b.md>) [c](d.md?x=1) [e][f]\n\n[f]: g.md\n[w]: https://x.io")).toEqual(["b.md", "d.md", "g.md"]);
  });
});

describe("CODEOWNERS escapes", () => {
  it("keeps an escaped space inside the pattern", () => {
    const co = parseCodeowners("* @acme/everyone\n/knowledge/team\\ docs/ @acme/docs\n");
    expect(co.rules[1]).toMatchObject({ pattern: "/knowledge/team\\ docs/", owners: [{ raw: "@acme/docs" }] });
    expect(resolveTeamOwner(co, "knowledge/team docs/x.md", "acme")).toMatchObject({ ok: true, team: "docs" });
  });

  it("treats escaped glob characters literally", () => {
    expect(patternToRegex("docs/\\*.md").test("docs/*.md")).toBe(true);
    expect(patternToRegex("docs/\\*.md").test("docs/a.md")).toBe(false);
  });
});

describe("the server notices CODEOWNERS and config changes", () => {
  it("re-evaluates ownership when CODEOWNERS changes under it", async () => {
    const repo = makeRepo({ ...INDEX, "knowledge/x.md": page({ id: "x", title: "Rotate keys" }) });
    cleanups.push(repo.cleanup);
    const s = new KnowledgeService(repo.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    expect((await s.read({ id: "x" })).citable).toBe(true);
    const co = join(repo.root, "CODEOWNERS");
    writeFileSync(co, readFileSync(co, "utf8").replace("@acme/platform", "@acme/payments"));
    const later = new Date(Date.now() + 5000);
    (await import("node:fs")).utimesSync(co, later, later);
    expect((await s.read({ id: "x" })).citable).toBe(false);
  });
});

describe("the watcher follows a moved knowledge root", () => {
  it("picks up a page added under the new root after config changes", { timeout: WATCH_START_MS + WATCH_EVENT_MS + 15_000 }, async () => {
    const repo = makeRepo({ ...INDEX, "docs-kb/index.md": page({ id: "index2", title: "New root" }) });
    cleanups.push(repo.cleanup);
    const s = new KnowledgeService(repo.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    s.watch();
    try {
      const cfg = join(repo.root, ".knowledge/config.yaml");
      writeFileSync(cfg, readFileSync(cfg, "utf8").replace("knowledge_root: knowledge", "knowledge_root: docs-kb"));
      const later = new Date(Date.now() + 5000);
      utimesSync(cfg, later, later);
      expect((await s.read({ id: "index2" })).title).toBe("New root"); // config reload
      // Deterministic: the watcher now follows the new root.
      expect((s as unknown as { watchedDir: string }).watchedDir).toBe(join(repo.root, "docs-kb"));
      // And the restarted watcher reports a change under it.
      await untilReported(join(repo.root, "docs-kb"), () => (s as unknown as { live: boolean }).live);
      writeFileSync(join(repo.root, "docs-kb/added.md"), page({ id: "added", title: "Added later" }));
      await expect.poll(() => s.read({ id: "added" }).then((p) => p.title, () => ""), { timeout: WATCH_EVENT_MS }).toBe("Added later");
    } finally {
      s.close();
    }
  });

  it("reports a change under the knowledge root, and marks the load stale", { timeout: WATCH_START_MS + 15_000 }, async () => {
    const repo = makeRepo(INDEX);
    cleanups.push(repo.cleanup);
    const loader = new RepoLoader(repo.root);
    try {
      loader.watch();
      await untilReported(join(repo.root, "knowledge"), () => loader.live);
      expect(loader.pending).toBe(true);
    } finally {
      loader.close();
    }
  });

  // A stopped worker's report may still be on its way when the next one starts: it says nothing
  // about the new stream, which may not be running yet.
  it("takes no report from a watcher it has stopped", () => {
    const repo = makeRepo({ ...INDEX, "docs-kb/index.md": page({ id: "index2", title: "New root" }) });
    cleanups.push(repo.cleanup);
    const loader = new RepoLoader(repo.root);
    try {
      loader.watch();
      const old = (loader as unknown as { watcher: Worker }).watcher;
      const cfg = join(repo.root, ".knowledge/config.yaml");
      writeFileSync(cfg, readFileSync(cfg, "utf8").replace("knowledge_root: knowledge", "knowledge_root: docs-kb"));
      const later = new Date(Date.now() + 5000);
      utimesSync(cfg, later, later);
      loader.current();
      const now = (loader as unknown as { watcher: Worker }).watcher;
      expect(now).toBeInstanceOf(Worker);
      expect(now).not.toBe(old);
      old.emit("message", null);
      expect(loader.live).toBe(false);
      expect(loader.pending).toBe(false);
      now.emit("message", null);
      expect(loader.live).toBe(true);
      expect(loader.pending).toBe(true);
    } finally {
      loader.close();
    }
  });

  // Its worker gone (it failed, or ended), the loader watches nothing, and a call WATCH_SWEEP_MS
  // later starts another. A watch that fails each time (Linux's inotify limit, say) starts no worker
  // on every call, and loads nothing again where no page changed (Codex, on this change).
  it("starts another watcher WATCH_SWEEP_MS after its worker ends, loading only what changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const repo = makeRepo(INDEX);
    cleanups.push(repo.cleanup);
    const loader = new RepoLoader(repo.root);
    const watcher = () => (loader as unknown as { watcher: Worker | null }).watcher;
    try {
      loader.watch();
      const loads = loader.loads;
      const first = watcher()!;
      await first.terminate();
      await new Promise((r) => setImmediate(r)); // its exit event
      vi.advanceTimersByTime(WATCH_SWEEP_MS - 1);
      loader.current();
      expect(watcher(), "1 ms early").toBeNull();
      vi.advanceTimersByTime(1);
      loader.current();
      expect(watcher()).toBeInstanceOf(Worker);
      expect(watcher()).not.toBe(first);
      expect(loader.loads).toBe(loads);
    } finally {
      loader.close();
      vi.useRealTimers();
    }
  });
});
