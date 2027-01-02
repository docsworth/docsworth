import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_DIR } from "../src/core/comment-store.js";
import { COMMENTS_BRANCH, noComments, serializeComments, type StoredComment } from "../src/core/comments.js";

// Comments left where Docsworth keeps them, for a test that something doesn't read them.

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const gitIn = (root: string, args: string[], input?: string) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"], env: GIT_ENV }).trim();

/** Makes the folder at `root` a clone of `slug`, with no commit and a remote that reaches nothing. */
export function asClone(root: string, slug: string): void {
  gitIn(root, ["init", "-q", "-b", "main"]);
  gitIn(root, ["remote", "add", "origin", `https://github.com/${slug}.git`]);
  gitIn(root, ["config", `url.${join(root, "no-such-remote")}/.insteadOf`, "https://github.com/"]);
}

/** A comment saying `text` (and `over`) on each page of `ids`, wherever comments are kept: the folder's files, and the branch as the clone at `root` (`asClone`) last fetched it. */
export function commentIn(root: string, ids: readonly string[], text: string, over: Partial<StoredComment> = {}): void {
  const files = ids.map((id) => ({ id, content: serializeComments({ ...noComments(id), comments: [{ id: "0".repeat(16), by: { login: "sam", id: 3 }, at: "2026-11-01T12:00:00.000Z", acl: "internal", text, ...over }] }) }));
  mkdirSync(join(root, LOCAL_DIR), { recursive: true });
  for (const f of files) writeFileSync(join(root, LOCAL_DIR, `${f.id}.json`), f.content);
  // By its path, not on stdin: a long stdin once hung here, git waiting to read what Node never wrote (a Mac at a load of 400, 2026-12-30).
  const pages = gitIn(root, ["mktree"], files.map((f) => `100644 blob ${gitIn(root, ["hash-object", "-w", "--no-filters", join(root, LOCAL_DIR, `${f.id}.json`)])}\t${f.id}.json\n`).join(""));
  const tree = gitIn(root, ["mktree"], `040000 tree ${pages}\tpages\n`);
  gitIn(root, ["update-ref", `refs/remotes/origin/${COMMENTS_BRANCH}`, gitIn(root, ["commit-tree", tree, "-m", "comment"])]);
}
