// Every URL Docsworth sends a credential to must be https, except on loopback (tests and
// local fakes). Plain http would put a GitHub or Confluence token on the wire in clear.

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Why `raw` may not carry a credential, or null when it may. */
export function insecureUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "is not a valid URL";
  }
  // A password in the URL would be echoed by every error and log that names it.
  if (u.username || u.password) return "must not carry a user name or password; give credentials through their own setting";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname.replace(/\.$/, ""))) return null;
  return "must use https:// (plain http is allowed only on loopback), since the token is sent to it";
}

/** github.com's REST API. */
export const GITHUB_API = "https://api.github.com";

/**
 * Whether `raw` names github.com's REST API. Only a yes or no: a token then goes to
 * GITHUB_API itself, never to `raw`.
 */
export function isGithubApi(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.host === "api.github.com";
  } catch {
    return false;
  }
}

/**
 * The GitHub API a token may go to: DOCSWORTH_GITHUB_API_URL, else github.com's. Null when the
 * config's github.api_url names another: the config is read from the working tree, a branch
 * under review included, and a branch's config mustn't choose where the user's token goes.
 */
export function tokenApi(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DOCSWORTH_GITHUB_API_URL) return env.DOCSWORTH_GITHUB_API_URL;
  return configured && !isGithubApi(configured) ? null : GITHUB_API;
}

/** A URL for an error message: scheme and host only, never a path, user or password. */
export function urlForError(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "(not a URL)";
  }
}

/**
 * The GitHub the config names, by the host its repositories are cloned from: github.com, or
 * `github.api_url`'s host. GitHub Enterprise Server serves its API under the same host
 * (`https://ghe.example.com/api/v3`); GHE.com from `api.` before it (`https://api.acme.ghe.com`).
 */
export function githubHost(config: { github: { api_url?: string } }): string {
  const api = config.github.api_url;
  if (!api || isGithubApi(api)) return "github.com";
  const u = new URL(api);
  const host = u.hostname.toLowerCase();
  return host.startsWith("api.") && u.pathname.replace(/\/+$/, "") === "" ? host.slice("api.".length) : host;
}
