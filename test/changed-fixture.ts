import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, expect } from "vitest";
import { changedSinceVerified } from "../src/core/changed-since.js";
import { loadRepo } from "../src/core/repo.js";
import { recordPath, serializeRecord, type VerificationRecord } from "../src/core/verifications.js";
import { gitAt, gitIn } from "./git-fixture.js";
import { NOW, page } from "./helpers.js";

// A clone of a knowledge repository on GitHub with a history a test writes, for what says a page
// changed since it was verified: the pages' commits, and the records on the clone's records ref.

/** Run after each test, the last first: what uses a folder stops before the folder goes. */
export const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

export const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n";
export const OWNERS = "/knowledge/ @acme/platform\n";
export const A = "knowledge/a.md";
export const B = "knowledge/b.md";

/** Page `id`, verified on 1 October unless told otherwise. */
export const doc = (id: string, body: string, fm: Record<string, unknown> = {}) => page({ id, title: id, last_verified: "2026-10-01", ...fm }, body);

/** A clone of a knowledge repository on GitHub, with no commit yet: made once, then copied. */
let empty: string | null = null;
function emptyClone(): string {
  if (!empty) {
    empty = mkdtempSync(join(tmpdir(), "docsworth-changed-"));
    const { git } = gitAt(empty);
    git(["remote", "add", "origin", "https://github.com/acme/knowledge.git"]);
    // A service fetches in the background: from a path that isn't there, never from GitHub.
    git(["config", `url.${join(empty, "no-such-remote")}/.insteadOf`, "https://github.com/"]);
  }
  return empty;
}
afterAll(() => empty && rmSync(empty, { recursive: true, force: true }));

/**
 * A knowledge repository with a config and an owner, its history written by one git process a
 * commit (three are slow on a loaded machine), and the files with it.
 */
export function kb(config = CONFIG) {
  const root = mkdtempSync(join(tmpdir(), "docsworth-changed-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cpSync(emptyClone(), root, { recursive: true });
  const fx = { root, git: gitIn(root) };
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const inline = (files: Record<string, string>) => Object.entries(files).map(([path, text]) => `M 100644 inline ${JSON.stringify(path)}\n${data(text)}`);
  const committer = (date: string) => `committer Tess <t@example.com> ${Date.parse(`${date}T12:00:00Z`) / 1000} +0000\n`;
  const records: Record<string, string> = {};
  let gone: string[] = [];
  let first = true;
  const result = (now = NOW) => {
    const repo = loadRepo(root, undefined, { now });
    expect(repo.invalid).toEqual([]);
    const since = changedSinceVerified(repo, now);
    // Whatever it can't tell of, it says why, and of nothing else.
    expect([...since.why.keys()].map((p) => p.path).sort()).toEqual([...since.untold].map((p) => p.path).sort());
    return { repo, ...since };
  };
  return {
    ...fx,
    write,
    /** Take files away, in the next commit too. */
    remove(...paths: string[]) {
      for (const p of paths) rmSync(join(root, p), { recursive: true, force: true });
      gone.push(...paths);
    },
    /** Commit `files` on `date`, on the branch checked out, merging `merged` if given. */
    put(date: string, files: Record<string, string>, merged?: string) {
      const all = first ? { ".knowledge/config.yaml": config, CODEOWNERS: OWNERS, ...files } : files;
      write(all);
      const branch = fx.git(["symbolic-ref", "HEAD"]).trim();
      const from = first ? "" : `from ${branch}^0\n`;
      const sha = fx.git(["fast-import", "--quiet", "--force"], {}, `commit ${branch}\nmark :1\n${committer(date)}data 0\n${from}${merged ? `merge ${merged}\n` : ""}${gone.map((p) => `D ${JSON.stringify(p)}\n`).join("")}${inline(all).join("")}\nget-mark :1\n`).trim();
      first = false;
      gone = [];
      return sha;
    },
    /** Write a record for page `id`, as verified at `commit`, on the clone's records ref. */
    record(id: string, path: string, commit: string, over: Partial<VerificationRecord> = {}) {
      records[recordPath(id)] = serializeRecord({ format: 1, id, path, verified: "2026-10-20", by: "alice", team: "platform", commit, ...over });
      fx.git(["fast-import", "--quiet", "--force"], {}, `commit refs/remotes/origin/docsworth/verifications\n${committer("2026-10-20")}data 0\n${inline(records).join("")}`);
    },
    result,
    /** The ids of the pages that say they changed. */
    changed: (now = NOW) => [...result(now).changed].map((p) => p.id).sort(),
    /** The ids of the citable pages it can't tell of. */
    untold: (now = NOW) => [...result(now).untold].map((p) => p.id).sort(),
    /** Why, by the path of each of those pages. */
    why: (now = NOW) => Object.fromEntries([...result(now).why].map(([p, reason]) => [p.path, reason])),
  };
}
