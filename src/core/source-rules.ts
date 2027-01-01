// What a page may name a file by, in `sources`, and where it may say its truth lives, in `source_of_truth`
// (docs/format-spec.md, "Sources" and "Where the truth lives"). On its own, for the web app to say what's
// wrong before anything is sent.

/** A file as someone names it, or a folder: Docsworth looks its commit up (`nameSources`). */
export interface SourceFile {
  /** `owner/name`, on the GitHub the config names. */
  repo: string;
  /** A regular file, or a folder, from the repository's top. Git says which: a folder has no `/` at its end, which an older Docsworth refuses. */
  path: string;
}
/** The same as a caller may give it: without its repository, it's in the knowledge repository. */
export type SourceFileGiven = Pick<SourceFile, "path"> & Partial<SourceFile>;

export const MAX_SOURCES = 20;
/** GitHub's owner (letters, digits, `-`, and `_` on Enterprise) and repository name. */
export const SOURCE_REPO_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const PATH_BAD = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export const validPath = (p: unknown): p is string =>
  typeof p === "string" && p.length >= 1 && p.length <= 1024 && !PATH_BAD.test(p) && p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");

/** A path's folders and name, as a file system may take them for one: `Docs/x.md` can open `docs/x.md`, on a disk that ignores case. */
const names = (path: string) => path.normalize("NFKC").toUpperCase().toLowerCase().split("/").filter((n) => n !== "" && n !== ".");

/** What's said of a file, or a folder, of the knowledge repository that can't be a page's source, after "is" or "it's". The path is never said. */
export const AMONG_PAGES = "in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files";
export const HOLDS_PAGES = "a folder that holds the knowledge repository's pages: a page can name only that repository's other files and folders";

/**
 * Why a file or a folder of the knowledge repository can't be a page's source, or null where it can: it's outside each of
 * `folders`, where its pages are, and outside Docsworth's own, and holds none of them. A page that named itself would be changed by every
 * verify, and one that named another could show it to someone who can't see it. `.` is the whole repository: none may be.
 */
export const amongPages = (path: string, folders: readonly string[]): string | null => {
  const at = names(path);
  for (const folder of [".knowledge", ...folders].map(names)) if (folder.every((n, i) => i >= at.length || n === at[i])) return folder.length > at.length ? HOLDS_PAGES : AMONG_PAGES;
  return null;
};
export const outsidePages = (path: string, folders: readonly string[]): boolean => amongPages(path, folders) === null;

/** Whether two name one file: GitHub reads a repository's name in any case. */
export const sameSource = (a: SourceFile, b: SourceFile) => a.repo.toLowerCase() === b.repo.toLowerCase() && a.path === b.path;

/** Whether `file` is at `path`, which a page names, or in the folder there. */
export const isAt = (path: string, file: string) => file === path || file.startsWith(`${path}/`);

/**
 * What's wrong with a page's `source_of_truth`, to follow the field's name, or null: `page` (it's the
 * original), `code` (it follows the files it names), or a link to where its truth is kept up to date.
 */
export function truthProblem(v: unknown): string | null {
  if (v === "page" || v === "code") return null;
  // `https://https://…`: one pasted after what was there already, which a URL parser takes for a server called "https".
  if (typeof v !== "string" || !/^https?:\/\/(?!https?:)/i.test(v) || v.length > 2000 || /[\s<>\\\u0000-\u001f\u007f-\u009f]/.test(v) || !URL.canParse(v))
    return "must be `page`, `code`, or an http or https link of at most 2000 characters";
  const { username, password } = new URL(v);
  return username || password ? "is a link with a user name or password in it, which everyone who can read the page would see" : null;
}

/** Of a page that says `code` and names nothing it could follow: lint's error, and a write's refusal. */
export const CODE_NAMES_NO_FILE = "a page whose `source_of_truth` is `code` must name a file in `sources`: name one, or say something else in `source_of_truth`";
