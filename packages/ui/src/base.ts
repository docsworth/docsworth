// Where the app is served from. On a server of several repos (the login service), each repo's
// app is under /r/<name>/, so a bookmark or a shared link says which repo it's for; on a server
// of one (`docsworth serve <dir>`), at /, as it always was. Every app path goes through
// appPath: Link's href, the router's navigate, and the links a page's markdown renders. The
// browser extension never sets a base: its panel routes the same paths itself.

/** A repo's name, as the server names it in paths. */
export const REPO_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

let base = "";

/** The repo a path is under (`/r/<name>/…`), or null. */
export function repoFromPath(pathname: string): string | null {
  const name = /^\/r\/([^/]+)(?:\/|$)/.exec(pathname)?.[1];
  return name !== undefined && REPO_NAME.test(name) ? name : null;
}

/** Sets the base, `/r/<name>` or "" (once, as the app starts). */
export function setAppBase(next: string): void {
  base = next;
}

export const appBase = (): string => base;

/** The repo this app is for, or null at the root. */
export const appRepo = (): string | null => repoFromPath(base);

/** An app path (`/p/x`, `/search?q=…`) as a URL path under the base. Anything else is left as it is. */
export function appPath(path: string): string {
  if (!base || !path.startsWith("/") || path.startsWith("//")) return path;
  if (path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}?`) || path.startsWith(`${base}#`)) return path;
  return base + path;
}

/** A URL path as an app path: the base taken off. */
export function stripBase(pathname: string): string {
  if (!base || (pathname !== base && !pathname.startsWith(`${base}/`))) return pathname;
  return pathname.slice(base.length) || "/";
}
