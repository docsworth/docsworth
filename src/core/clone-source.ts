import type { Config } from "./config.js";
import { defaultBranch, GIT, gitAt, READ_ONLY } from "./git.js";
import { BlobTooLargeError, GitHubError } from "./github.js";
import { knowledgeOf } from "./repo.js";
import type { ToPin } from "./schema.js";
import { type PinLeft, pinResolver, SOURCE_REASONS, type SourceOptions, type SourceReads } from "./sources.js";
import { githubHost } from "./url.js";
import { cloneRemote, NO_FETCH, type RecordsHooks } from "./verifications.js";

// The files of the knowledge repository itself, read from a clone of it, which has that repository's history: for
// `docsworth verify` with no token, and for a folder in local mode. The rules are the ones GitHub's answers go through
// (`sources.ts`): only what answers is another, so which files a page may name is still `outsidePages`' to say, by the
// config here and by the one at the commit that's read.

interface Clone extends SourceReads {
  /** The remote-tracking ref read, as a person names it: `origin/main`. */
  ref: string;
  /** Whether the default branch, as last fetched, holds `commit`. */
  holds(commit: string): boolean;
}

/** Whether `root` is its clone's top: in a folder of it, a path would be read from another place than GitHub reads it from. */
const isTop = (root: string) => {
  const r = gitAt(root, ["rev-parse", "--show-prefix"], NO_FETCH);
  return r.status === 0 && !r.stdout.trim();
};

/** `repo`, as the clone at `root` has its `branch` at `tip`, answering as GitHub would. */
function readsAt(root: string, { slug, url, branch, tip }: { slug: string; url: string; branch: string; tip: string }): SourceReads {
  /** What git says, or GitHub's own answer for what isn't there. */
  const git = async (...args: string[]) => {
    const r = await GIT.run(root, args);
    if (r.status !== 0) throw new GitHubError(404, "git", args[0]!, r.stderr.trim());
    return r.stdout.toString("utf8");
  };
  // They're asked only for when something came onto the branch, which a clone doesn't know.
  const noRecord = async () => {
    throw new GitHubError(404, "git", slug, "a clone has no record of a branch's moves");
  };
  return {
    getRepo: async () => ({ id: 0, full_name: slug, html_url: url, default_branch: branch, private: true }),
    getBranchSha: async () => tip,
    getCommit: async (_, sha) => {
      // `GIT.run` never prints a signature's check before it, whatever the person's config says.
      const [tree, date] = (await git("log", "-1", "--format=%T%n%cI", `${sha}^{commit}`, "--")).split("\n");
      return { sha, message: "", tree: { sha: tree! }, committer: { date } };
    },
    getTree: async (_, sha) => ({
      sha,
      truncated: false,
      tree: [...(await git("ls-tree", "-z", "--full-tree", sha)).matchAll(/(\d{6}) (\w+) ([0-9a-f]+)\t([^\0]+)\0/g)].map(([, mode, type, id, path]) => ({ mode: mode!, type: type!, sha: id!, path: path! })),
    }),
    getBlob: async (_, sha, max) => {
      if (Number(await git("cat-file", "-s", sha)) > max) throw new BlobTooLargeError(max);
      return git("cat-file", "blob", sha);
    },
    listMoves: noRecord,
    entriesAt: noRecord,
    isIn: noRecord,
  };
}

/**
 * The knowledge repository as the clone at `root` last fetched its default branch; or what would let it be read. Null where
 * nothing would: no remote's URL names `github.repo`, git would have to fetch objects, or `root` isn't the clone's top.
 */
function cloneOf(root: string, config: Config, hooks: RecordsHooks): Clone | { fix: string } | null {
  const slug = config.github.repo;
  const clone = slug ? cloneRemote(root, slug, hooks) : null;
  if (!slug || !clone?.remote || !clone.readable || !isTop(root)) return null;
  const main = defaultBranch(root, clone.remote);
  if ("why" in main) return { fix: `run \`git remote set-head ${clone.remote} --auto\`, which tells this clone the default branch` };
  return {
    ...readsAt(root, { slug, url: `https://${githubHost(config)}/${slug}`, ...main }),
    ref: `${clone.remote}/${main.branch}`,
    holds: (commit) => gitAt(root, [...READ_ONLY, "merge-base", "--is-ancestor", commit, main.tip], NO_FETCH).status === 0,
  };
}

/**
 * How a folder in local mode reads its pages' sources: those in its own repository, which is the one `origin` names (`slug`), as
 * the last commit here has them, as what's said beside Verify goes by (since-verified.ts). One in any other isn't read, and says so.
 * No answer has an address on GitHub: nothing says that a commit here was ever pushed. Null where there's nothing to read by.
 */
export function localSources(root: string, config: Config, slug: string | undefined): { gh: SourceReads; opts: SourceOptions } | null {
  if (config.github.repo || !slug || !isTop(root) || !cloneRemote(root, slug)?.readable) return null;
  const tip = gitAt(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], NO_FETCH).stdout.trim();
  if (!tip) return null; // no commit yet
  const isOwn = (repo: string) => repo.toLowerCase() === slug.toLowerCase();
  return {
    gh: readsAt(root, { slug, url: "", branch: "HEAD", tip }),
    opts: { ...knowledgeOf(root, config), knowledgeRepo: slug, canRead: async (repo) => isOwn(repo) || SOURCE_REASONS.elsewhere },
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
