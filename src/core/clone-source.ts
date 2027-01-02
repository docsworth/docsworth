import type { Config } from "./config.js";
import { defaultBranch, gitAt, READ_ONLY } from "./git.js";
import { GitHubError } from "./github.js";
import { knowledgeOf } from "./repo.js";
import type { ToPin } from "./schema.js";
import { type PinLeft, pinResolver, type SourceReads } from "./sources.js";
import { githubHost } from "./url.js";
import { cloneRemote, NO_FETCH, type RecordsHooks } from "./verifications.js";

// `docsworth verify` with no token: a file of the knowledge repository itself is pinned from the clone, which has
// that repository's history. The rules are the ones GitHub's answers go through (`pinResolver`): only what
// answers is another, so which files a page may name is still `outsidePages`' to say, by the config here and
// by the default branch's.

interface Clone extends SourceReads {
  /** The remote-tracking ref read, as a person names it: `origin/main`. */
  ref: string;
  /** Whether the default branch, as last fetched, holds `commit`. */
  holds(commit: string): boolean;
}

/**
 * The knowledge repository as the clone at `root` last fetched its default branch, answering as GitHub would; or what would let
 * it. Null where nothing would: no remote's URL names `github.repo`, git would have to fetch objects, or `root` isn't the
 * clone's top, where a path would be read from another folder than GitHub reads it from.
 */
function cloneOf(root: string, config: Config, hooks: RecordsHooks): Clone | { fix: string } | null {
  const slug = config.github.repo;
  const clone = slug ? cloneRemote(root, slug, hooks) : null;
  if (!slug || !clone?.remote || !clone.readable || gitAt(root, ["rev-parse", "--show-prefix"]).stdout.trim()) return null;
  const main = defaultBranch(root, clone.remote);
  if ("why" in main) return { fix: `run \`git remote set-head ${clone.remote} --auto\`, which tells this clone the default branch` };
  const run = (...args: string[]) => gitAt(root, [...READ_ONLY, ...args], NO_FETCH);
  /** What git says, or GitHub's own answer for what isn't there. */
  const git = async (...args: string[]) => {
    const r = run(...args);
    if (r.status !== 0) throw new GitHubError(404, "git", args[0]!, r.stderr.trim());
    return r.stdout;
  };
  // They're asked only for when something came onto the branch, which a clone doesn't know.
  const noRecord = async () => {
    throw new GitHubError(404, "git", slug, "a clone has no record of a branch's moves");
  };
  return {
    ref: `${clone.remote}/${main.branch}`,
    holds: (commit) => run("merge-base", "--is-ancestor", commit, main.tip).status === 0,
    getRepo: async () => ({ id: 0, full_name: slug, html_url: `https://${githubHost(config)}/${slug}`, default_branch: main.branch, private: true }),
    getBranchSha: async () => main.tip,
    getCommit: async (_, sha) => ({ sha, message: "", tree: { sha: (await git("rev-parse", "--verify", `${sha}^{tree}`)).trim() } }),
    getTree: async (_, sha) => ({
      sha,
      truncated: false,
      tree: [...(await git("ls-tree", "-z", "--full-tree", sha)).matchAll(/(\d{6}) (\w+) ([0-9a-f]+)\t([^\0]+)\0/g)].map(([, mode, type, id, path]) => ({ mode: mode!, type: type!, sha: id!, path: path! })),
    }),
    getBlob: (_, sha) => git("cat-file", "blob", sha),
    listMoves: noRecord,
    entriesAt: noRecord,
    isIn: noRecord,
  };
}

/**
 * `pinResolver` with no token to read GitHub, for `why`: the knowledge repository's own files from the clone, and any
 * other source left. A pin is always a commit the default branch had when it was last fetched. One already newer than that
 * stays, since moving it would take it back.
 */
export function offlinePins(root: string, config: Config, why: string, hooks: RecordsHooks = {}): ReturnType<typeof pinResolver> {
  const found = cloneOf(root, config, hooks);
  const clone = found && "holds" in found ? found : null;
  const resolve = clone && pinResolver(clone, knowledgeOf(root, config));
  return async (sources) => {
    const left: PinLeft[] = [];
    const leave = (s: ToPin, reason: string) => void left.push({ repo: s.repo, path: s.path, from: s.commit ?? null, reason, confirmed: false });
    const own = sources.filter((s) => {
      if (!found || s.repo.toLowerCase() !== config.github.repo!.toLowerCase()) leave(s, `not read: ${why}`);
      else if (!clone) leave(s, `not read: ${why}, or ${(found as { fix: string }).fix}`);
      else if (s.commit && !clone.holds(s.commit)) leave(s, `the commit it names isn't on ${clone.ref} as this clone last fetched it: run \`git fetch\` and verify again, or give Docsworth a GitHub token`);
      else return true;
      return false;
    });
    const r = resolve ? await resolve(own) : { pins: [], left: [] };
    return { pins: r.pins, left: [...left, ...r.left.map((l) => (l.confirmed ? { ...l, reason: `${l.reason} (${clone!.ref}, as this clone last fetched it)` } : l))] };
  };
}
