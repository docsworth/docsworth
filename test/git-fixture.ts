import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// A git checkout for a test: commits with the dates, authors and subjects a test names, and
// none of the developer's own git config (a hook or signing key can't change a fixture).

const FIXTURE_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

export interface GitFixture {
  root: string;
  git(args: string[], env?: Record<string, string>, input?: string): string;
  write(files: Record<string, string>): void;
  remove(...paths: string[]): void;
  /** Stage everything and commit it: on `date` (YYYY-MM-DD), by `author` (at `email`), with `subject`. Returns the commit's sha. */
  commit(date: string, subject?: string, author?: string, email?: string): string;
}

/** git in `root`, a checkout already there. */
export const gitIn = (root: string): GitFixture["git"] => (args, env = {}, input) =>
  execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", input, env: { ...process.env, ...FIXTURE_ENV, ...env } });

/** Makes `root` (a directory that exists, an acme copy say) a git checkout, its files uncommitted. */
export function gitAt(root: string): GitFixture {
  const git = gitIn(root);
  git(["init", "-q", "-b", "main"]);
  return {
    root,
    git,
    write(files) {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
    },
    remove(...paths) {
      for (const p of paths) rmSync(join(root, p), { recursive: true, force: true });
    },
    commit(date, subject = `change on ${date}`, author = "Tess Tester", email = "t@example.com") {
      git(["add", "-A"]);
      const at = `${date}T12:00:00Z`;
      // By environment, which wins over config and over a GIT_AUTHOR_NAME the caller's has (the
      // public export's verify sets one).
      const who = { GIT_AUTHOR_NAME: author, GIT_COMMITTER_NAME: author, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email };
      git(["commit", "-q", "--allow-empty", "-m", subject], { ...who, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
      return git(["rev-parse", "HEAD"]).trim();
    },
  };
}
