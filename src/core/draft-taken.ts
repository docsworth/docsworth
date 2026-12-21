import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { claimedByOpenDraft, draftBranchId, stemsOf } from "./draft-name.js";
import { splitFrontmatter } from "./frontmatter.js";
import { BlobTooLargeError, type GitHubClient } from "./github.js";
import { type Repo, walkMarkdown } from "./repo.js";

// What a drafted page's name may not be. A random name never met another, so none of this was
// needed; a name read from the title meets pages the checkout hasn't seen yet and drafts not merged.
// Every page counts, hidden ones too: the caller learns only that a name is taken (draft-name.ts).

/** Ids and paths pages hold, and the stems of Docsworth's drafts still open (`claimedByOpenDraft`). */
export interface TakenNames {
  ids: Set<string>;
  paths: Set<string>;
  stems: Set<string>;
}

/** Whether a candidate page is taken: its id or path held, or an open draft could be at its path. */
export function isTaken(taken: TakenNames, page: { id: string; path: string }): boolean {
  return taken.ids.has(page.id) || taken.paths.has(page.path) || claimedByOpenDraft(page.path, taken.stems);
}

/**
 * A page's id as its frontmatter gives it, valid page or not (lint counts both for duplicates). Read
 * quietly: a YAML warning quotes the line it's about on stderr, and that line can be a hidden page's.
 */
export function idOf(text: string): string | undefined {
  const { data } = splitFrontmatter(text, { quiet: true });
  return typeof data?.id === "string" ? data.id : undefined;
}

/** What the loaded repo holds: every page's id and path, the ones that didn't validate too. */
export function takenInRepo(repo: Repo): TakenNames {
  const taken: TakenNames = { ids: new Set(), paths: new Set(), stems: new Set() };
  for (const p of [...repo.pages, ...repo.invalid]) {
    taken.paths.add(p.path);
    if (p.id) taken.ids.add(p.id);
  }
  return taken;
}

/** Past this many pages main has that the checkout doesn't, draft_page asks for a pull instead. */
export const MAX_UNREAD_PAGES = 200;
/** A page read from main is at most this big; a bigger one can't be checked, so it refuses. */
export const MAX_PAGE_BYTES = 1024 * 1024;

/**
 * GitHub: adds what the default branch holds now (the checkout can be days behind it) and what
 * Docsworth's open drafts claim. A page main has as the checkout has it is known; any other is read.
 * False when it can't read them all (a tree GitHub truncates, too many pages to read, one too big):
 * a name it couldn't check isn't given.
 */
export async function addTakenOnGitHub(taken: TakenNames, gh: GitHubClient, repoSlug: string, base: string, repo: Repo): Promise<boolean> {
  const root = `${repo.config.knowledge_root}/`;
  const known = new Map<string, string | undefined>([...repo.pages, ...repo.invalid].map((p) => [p.path, p.blob]));
  const commit = await gh.getCommit(repoSlug, await gh.getBranchSha(repoSlug, base));
  const tree = await gh.getTree(repoSlug, commit.tree.sha, { recursive: true });
  if (tree.truncated) return false;
  const unread: string[] = [];
  for (const e of tree.tree) {
    // As the loader walks: `.md` files under the knowledge root, outside dot directories, no links.
    if (e.type !== "blob" || e.mode === "120000" || !e.path.startsWith(root) || !e.path.endsWith(".md")) continue;
    if (e.path.slice(root.length).split("/").slice(0, -1).some((d) => d.startsWith("."))) continue;
    taken.paths.add(e.path);
    if (known.get(e.path) !== e.sha) unread.push(e.sha);
  }
  if (unread.length > MAX_UNREAD_PAGES) return false;
  for (const sha of unread) {
    let text: string;
    try {
      text = await gh.getBlob(repoSlug, sha, MAX_PAGE_BYTES);
    } catch (err) {
      if (err instanceof BlobTooLargeError) return false;
      throw err;
    }
    const id = idOf(text);
    if (id) taken.ids.add(id);
  }
  // Open PRs, not branches: a closed draft's branch can stay forever. A merged one's page is on main.
  for (const pr of await gh.listAllOpenPulls(repoSlug, base)) {
    const id = draftBranchId(pr.head.ref);
    if (!id) continue;
    for (const stem of stemsOf(id)) taken.stems.add(stem);
    // A team's PR holds pages added after the one its branch is named for (`pr_number`): its files.
    for (const path of await draftPrPages(gh, repoSlug, pr.number, pr.head.sha, root)) {
      taken.paths.add(path);
      taken.stems.add(stemOfPath(path));
    }
  }
  return true;
}

/** A page path's stem as a draft names it: its file's name, or a service's directory's for an index.md. */
function stemOfPath(path: string): string {
  const parts = path.split("/");
  const file = parts[parts.length - 1]!.replace(/\.md$/, "");
  return file === "index" ? (parts[parts.length - 2] ?? "") : file;
}

/** The pages each open draft PR adds, by its head commit: one listing per PR and head, kept a while. */
const DRAFT_PR_PAGES = new Map<string, string[]>();
const DRAFT_PR_PAGES_KEPT = 1000;

/**
 * The `.md` pages under the knowledge root that a draft PR adds (a Docsworth one holds at most 20
 * files). What's kept is every `.md` it adds, filtered here: one process can serve two checkouts of
 * a repository whose knowledge roots differ.
 */
async function draftPrPages(gh: GitHubClient, repoSlug: string, n: number, head: string, root: string): Promise<string[]> {
  const key = `${repoSlug}#${n}@${head}`;
  let added = DRAFT_PR_PAGES.get(key);
  if (!added) {
    const { files } = await gh.listPullFiles(repoSlug, n, 100);
    added = files.filter((f) => f.status === "added" && f.filename.endsWith(".md")).map((f) => f.filename);
    DRAFT_PR_PAGES.set(key, added);
    while (DRAFT_PR_PAGES.size > DRAFT_PR_PAGES_KEPT) DRAFT_PR_PAGES.delete(DRAFT_PR_PAGES.keys().next().value!);
  }
  return added.filter((path) => path.startsWith(root));
}

/** Forgets the draft PRs' listings (tests: fake repositories reuse their PR numbers and commit ids). */
export function resetDraftPrPages(): void {
  DRAFT_PR_PAGES.clear();
}

/**
 * Local mode, under the folder's write lock: whether a page on disk other than at `path` holds `id`.
 * No other Docsworth write lands between this and the write it guards.
 */
export function idHeldOnDisk(root: string, knowledgeRoot: string, id: string, path: string): boolean {
  for (const abs of walkMarkdown(join(root, knowledgeRoot))) {
    if (relative(root, abs).split(sep).join("/") === path) continue;
    if (idOf(readFileSync(abs, "utf8")) === id) return true;
  }
  return false;
}

/** Thrown under the folder's lock when a page saved since the load holds the id: the next number. */
export class NameTaken extends Error {
  constructor() {
    super("the name was taken since the repo was loaded");
  }
}
