import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { gitAt } from "./git.js";
import { githubRemote } from "./init.js";
import { pageRoute } from "./links.js";
import { percentDecoded } from "./references.js";
import type { Page, Repo } from "./repo.js";
import { githubHost } from "./url.js";

// The page an address or a path names, for `docsworth alerts` and for search. An address is compared with what's here
// and never opened.

/** What a link names, as far as this repo can tell: a page here, a file that should be one (`invalid`), no page where one should be (`gone`), or nothing it can check (`elsewhere`, and why, if there's more to say). */
export type LinkTarget = { page: Page; fragment: string | null } | { invalid: string } | { gone: string } | { elsewhere: string };

/** The most names a branch with slashes in it is tried at: no real one has more. */
const BRANCH_DEPTH = 8;
/** A branch or commit that's whole by itself: git keeps a branch as a file, so none is called `main/…` beside `main`. */
const WHOLE_BRANCH = /^(?:HEAD|main|master|[0-9a-f]{40})$/;
/** Go's templates, and the `${NAME}` that Flux and Grafana fill in. */
export const TEMPLATE = /\{\{|\$\{/;

/** A repository on github.com, `owner/name` in lower case, and where in it this folder is (`docs/`; "" at its top). */
export interface Origin {
  repo: string;
  prefix: string;
}

/** What a folder's `origin` remote says of that, the first time it's asked, then the same: two or three calls of git, for a load's life. */
export function originOf(root: string): () => Origin | null {
  let known: Origin | null | undefined;
  return () => {
    if (known !== undefined) return known;
    const at = gitAt(root, ["rev-parse", "--show-prefix"]);
    const remote = at.status === 0 ? githubRemote(root) : null;
    return (known = remote && { repo: `${remote.owner}/${remote.name}`.toLowerCase(), prefix: at.stdout.replace(/\n$/, "") });
  };
}

/**
 * Reads links against `repo`: by its config's GitHub repository, by `site_url`, by a page's id in the web app's address, and by its
 * path. Where the config names no repository (local mode), by the one `origin` names, asked only once a link to GitHub needs it.
 *
 * `blind`: `repo` has only the pages someone may be told of, and the answer mustn't tell them of another. So a link to a page
 * or a folder of pages that `repo` hasn't is `gone`, whatever the disk has, and so is one to an id, which could be a page's here.
 */
export function linkReader(repo: Repo, origin = originOf(repo.root), blind = false): (link: string) => LinkTarget {
  const { knowledge_root: root, static_dirs, github, site_url } = repo.config;
  const isThere = (path: string) => (blind ? repo.pages.some((p) => p.path.startsWith(`${path}/`)) : existsSync(join(repo.root, path)));
  const invalid = new Set(repo.invalid.map((p) => p.path));

  const at = (path: string): LinkTarget => {
    const page = repo.byPath.get(path);
    if (page) return { page, fragment: null };
    if (invalid.has(path)) return { invalid: path };
    if (blind && !`${path}/`.startsWith(`${root}/`)) return { elsewhere: "outside the pages' folder" };
    // A page's file was loaded, or is invalid. One that's neither isn't there, whatever a disk that ignores case says.
    const pageFile = path.startsWith(`${root}/`) && path.endsWith(".md");
    return !pageFile && isThere(path) ? { elsewhere: `${path || "the repository"} isn't a page` } : { gone: `no page at ${path}` };
  };

  const host = githubHost(repo.config);
  // The config's repository is read from its top. `origin` is only ever one on github.com, so it's none of another host's.
  const named = github.repo ? { repo: github.repo.toLowerCase(), prefix: "" } : null;
  const ours = () => named ?? (host === "github.com" ? origin() : null);
  const byGithub = (u: URL): LinkTarget | null => {
    const from = hostOf(u).replace(/^www\./, "");
    const rawHost = host === "github.com" && from === "raw.githubusercontent.com";
    if (!rawHost && from !== host) return null;
    let parts = segments(u);
    // GitHub Enterprise Server serves a raw file under `/raw/<owner>/<name>/`.
    const rawPath = host !== "github.com" && parts[0] === "raw";
    if (rawPath) parts = parts.slice(1);
    let rest = parts.slice(rawHost || rawPath ? 2 : 3);
    const ofFile = rest.length > 1 && (rawHost || rawPath || /^(?:blob|raw|blame|edit|tree)$/.test(parts[2]!));
    const own = ours();
    if (!own) return { elsewhere: ofFile ? "the config has no `github.repo` to compare it with" : "" };
    if (parts.slice(0, 2).join("/").toLowerCase() !== own.repo) return { elsewhere: "" };
    if (!ofFile) return { elsewhere: "not a file's address" };
    if (rest[0] === "refs" && rest[1] === "heads") rest = rest.slice(2);
    // The file's path, each way the branch's name can be cut from it, the shortest first.
    const branch = github.default_branch?.split("/");
    const cut = branch?.every((name, i) => rest[i] === name) ? branch.length : WHOLE_BRANCH.test(rest[0] ?? "") ? 1 : null;
    const whole = cut !== null ? [rest.slice(cut).join("/")] : rest.slice(1, 1 + BRANCH_DEPTH).map((_, i) => rest.slice(i + 1).join("/"));
    // The folder itself too, which has no slash after it: `tree/main/teams/docs`.
    const paths = whole.filter((p) => `${p}/`.startsWith(own.prefix)).map((p) => p.slice(own.prefix.length));
    if (own.prefix && !paths.length) return { elsewhere: `a file of this repository outside ${own.prefix}` };
    return at(paths.find((p) => repo.byPath.has(p) || invalid.has(p)) ?? paths.find((p) => p.startsWith(`${root}/`)) ?? paths[0] ?? "");
  };

  // The docs site: each page at its one route, else at its file's own path, as a site that isn't Docusaurus serves it.
  const site = site_url ? new URL(site_url) : null;
  const routes = new Map<string, string>();
  const add = (route: string, path: string) => routes.has(route) || routes.set(route, path);
  const files = site ? [...repo.pages, ...repo.invalid] : [];
  for (const p of files) add(pageRoute(p.path.slice(root.length + 1), p.slug, p.id), p.path);
  for (const p of files) add(p.path.slice(root.length + 1).replace(/\.md$/, ""), p.path);
  const bySite = (u: URL): LinkTarget | null => {
    if (!site || hostOf(u) !== hostOf(site) || u.port !== site.port) return null;
    const under = segments(site);
    const parts = segments(u);
    if (!under.every((s, i) => parts[i] === s)) return null;
    const asked = parts.slice(under.length).join("/");
    const file = routes.get(asked.replace(/(?:^|\/)index\.html$|\.(?:html|md)$/, ""));
    if (file) return at(file);
    // A folder's list of pages, which a site makes, or a file it serves as it is.
    if ([root, ...static_dirs].some((dir) => isThere(posix.join(dir, asked)))) return { elsewhere: "a folder or a file of the docs site, not a page" };
    return { gone: `no page of this repo is at /${asked} on the docs site` };
  };

  // The web app, wherever it's served: `/p/<id>`, and under `/r/<name>/` on a server of several repos.
  const byApp = (u: URL): LinkTarget | null => {
    const parts = segments(u);
    const [p, id, ...more] = parts[0] === "r" && parts.length > 2 ? parts.slice(2) : parts;
    if (p !== "p" || id === undefined || more.length) return null;
    const file = (repo.byId.get(id) ?? repo.invalid.find((page) => page.id === id))?.path;
    // Another site can have a `/p/…` too, so a page that isn't here isn't said to be gone.
    if (file) return at(file);
    return blind ? { gone: `no page here has the id ${id}` } : { elsewhere: `no page here has the id ${id}, if that's Docsworth's web app` };
  };

  return (link) => {
    const base = link.split(/[?#]/, 1)[0]!;
    if (TEMPLATE.test(base)) return { elsewhere: "a template, filled in later" };
    let target: LinkTarget;
    if (URL.canParse(base)) {
      const u = new URL(base);
      target = (/^https?:$/.test(u.protocol) ? (byGithub(u) ?? bySite(u) ?? byApp(u)) : null) ?? { elsewhere: "" };
    } else {
      const path = resolved(base.replace(/\\/g, "/")).join("/");
      target = path.startsWith(`${root}/`) ? at(path) : { elsewhere: `neither an address nor a path under ${root}/` };
    }
    const hash = link.indexOf("#");
    return "page" in target && hash >= 0 && !TEMPLATE.test(link) ? { ...target, fragment: percentDecoded(link.slice(hash + 1)) } : target;
  };
}

/** A URL's host by name, as redaction compares it: with no trailing dot. */
const hostOf = (u: URL) => u.hostname.replace(/\.$/, "");

/** A path decoded, its dot segments resolved and never past the top, in its parts. */
const resolved = (path: string) => posix.normalize(`/${percentDecoded(path)}`).split("/").filter(Boolean);
/** A URL's: the parser has resolved the dots a browser would, and what it decodes to is read as a server reads it. */
const segments = (u: URL) => resolved(u.pathname);
