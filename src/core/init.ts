import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { CODEOWNERS_LOCATIONS } from "./codeowners.js";
import { CONFIG_PATH, ConfigSchema, loadConfig } from "./config.js";
import { countPages, siteIn } from "./docs-site.js";
import { formatDate, utcToday } from "./duration.js";
import { UserError } from "./errors.js";
import type { FetchLike } from "./github.js";
import { LocalFileError, localFilePath, localIdentity } from "./local-identity.js";
import { GITHUB_API, insecureUrl, isGithubApi, urlForError } from "./url.js";
import { ownedPackage, PUBLISHED_PACKAGE } from "./version.js";

// `docsworth init`: scaffold a knowledge repo in an existing git repo. Never overwrites.

export interface InitOptions {
  org: string;
  team: string;
  repo?: string;
  ci?: boolean;
  now: Date;
  /** Write nothing: `created` is then what a run would add. */
  dryRun?: boolean;
  /** The package the CI workflow runs; defaults to PUBLISHED_PACKAGE (tests pass one). */
  package?: string;
  /** The knowledge root, as the repo names it: an existing docs folder, say. Default: the config's, else `knowledge`. */
  knowledgeRoot?: string;
}

export class InitError extends UserError {}

export interface InitResult {
  created: string[];
  skipped: string[];
  hints: string[];
  /** How many pages the knowledge root held already: init writes none into a root that has some. */
  existingPages: number;
  /** Whether this run wrote the config: a rerun says nothing again. */
  firstRun: boolean;
}

/**
 * The origin remote's URL as configured. `git remote get-url` gives it after `insteadOf`, which
 * can turn a plain https://github.com URL into an SSH alias (the GTM trial, 2026-11-26).
 */
export function originUrl(root: string): string | null {
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout?.trim() || null;
  return git("config", "--get", "remote.origin.url") ?? git("remote", "get-url", "origin");
}

const GITHUB_HOSTS = new Set(["github.com", "ssh.github.com"]);

/** A name ssh may be asked about: letters, digits, dots, dashes and underscores. */
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The host ssh connects to for `alias`, by the user's ssh config (`sshConfig` instead, for
 * tests); null if ssh can't say. Only a plain name is asked about: OpenSSH before 9.6 put
 * shell characters in a name into a `Match exec` command, and `%` is its own token character.
 */
function sshHostname(alias: string, sshConfig?: string): string | null {
  if (!HOST_NAME.test(alias)) return null;
  // `--` ends the options, so a host named like one stays a host.
  const r = spawnSync("ssh", [...(sshConfig ? ["-F", sshConfig] : []), "-G", "--", alias], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? (/^hostname (\S+)$/m.exec(r.stdout)?.[1]?.toLowerCase() ?? null) : null;
}

/**
 * owner/name from the origin remote, if it's a GitHub repo: an https or SSH URL for github.com,
 * or an SSH alias that the user's ssh config sends there (`git@github-work:owner/name.git`).
 */
export function githubRemote(root: string, opts: { sshConfig?: string } = {}): { owner: string; name: string } | null {
  // As configured first, then as git's insteadOf rewrites it: a shorthand like `gh:owner/name`
  // says where it goes only after the rewrite, as 0.5.0 read every remote.
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout?.trim() || null;
  for (const url of new Set([originUrl(root), git("remote", "get-url", "origin")])) {
    const repo = url ? githubUrl(url, opts.sshConfig) : null;
    if (repo) return repo;
  }
  return null;
}

function githubUrl(url: string, sshConfig: string | undefined): { owner: string; name: string } | null {
  // scheme://[user@]host[:port]/owner/name, or scp-like [user@]host:owner/name
  const m = /^(?:(https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/|(?:[^@/:]+@)?([^/:]+):\/?)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return null;
  const [, scheme, schemeHost, scpHost, owner, name] = m;
  const host = (schemeHost ?? scpHost)!.toLowerCase();
  const ssh = scheme?.includes("ssh") || scpHost !== undefined;
  const github = GITHUB_HOSTS.has(host) || (ssh && GITHUB_HOSTS.has(sshHostname(host, sshConfig) ?? ""));
  return github ? { owner: owner!, name: name! } : null;
}

/**
 * What init says when it can't tell the org: the origin remote it couldn't read, if there is
 * one, quoted without the user and password a URL can carry (a CI token, say).
 */
export function missingOrgMessage(root: string): string {
  const url = originUrl(root)?.replace(/^([a-z][\w+.-]*:\/\/)[^@/]*@/i, "$1");
  return `${url ? `the origin remote (${url}) isn't a GitHub repo, or an SSH alias for one, that init can read` : "no GitHub remote found"}; pass --org <org>, and --repo <owner/name> for GitHub mode, or --local, where a team is a label Docsworth keeps itself`;
}

/**
 * The org local mode names when neither --org nor a GitHub remote gives one. In local mode the
 * org is a label, as a team is: CODEOWNERS says `@local/<team>`, and nothing on GitHub is asked.
 */
export const LOCAL_ORG = "local";

/**
 * In local mode, the lines for the person's own local.yaml that put them on `team` for the folder
 * at `root`, and that file's path; null when it already does. The web app's verify needs the
 * owning team among the person's teams, and they come from that file only, never the folder's.
 */
export function localTeamLines(root: string, team: string, env: NodeJS.ProcessEnv = process.env): { file: string; yaml: string } | null {
  const slug = team.toLowerCase();
  try {
    if (localIdentity(root, env).teams.has(slug)) return null;
  } catch (err) {
    // A file that doesn't read: serve names it and its line; the lines still say what to add.
    if (!(err instanceof LocalFileError)) throw err;
  }
  return { file: localFilePath(env), yaml: stringify({ repos: [{ path: realpathSync(root), teams: [slug] }] }) };
}

const LOCAL_INSTEAD = "Rerun with --local, where a team is a label Docsworth keeps itself, or --org and --repo for a repo an organization owns";

/**
 * GitHub mode names teams of `org`, and only an organization has teams: ask GitHub which kind
 * of account it is (finding 10: init wrote `@<user>/<team>` to CODEOWNERS, which can never
 * exist). Refuses a user account, or no account. If GitHub can't be asked, init goes on: what
 * comes back is a hint saying so.
 */
export async function checkGithubOrg(org: string, opts: { token: string | null; fetch?: FetchLike; apiUrl?: string }): Promise<string[]> {
  const doFetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const api = (opts.apiUrl || GITHUB_API).replace(/\/+$/, "");
  const insecure = insecureUrl(api);
  if (insecure) throw new InitError(`the GitHub API URL (${urlForError(api)}) ${insecure}`);
  const couldnt = (why: string) => [`couldn't ask GitHub whether ${org} is an organization (${why}); GitHub mode needs one, since a user account has no teams`];
  let res: Response;
  try {
    res = await doFetch(`${api}/users/${encodeURIComponent(org)}`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "docsworth", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return couldnt((err as Error).message);
  }
  const body = (await res.json().catch(() => ({}))) as { type?: unknown; message?: unknown };
  // A wrong API URL (a GitHub Enterprise host without /api/v3) answers 404 too: say which was asked.
  const at = isGithubApi(api) ? "" : ` at ${urlForError(api)}`;
  const wrongApi = at && " (if that isn't its API, set DOCSWORTH_GITHUB_API_URL to the one ending /api/v3)";
  if (res.status === 404) throw new InitError(`GitHub${at} has no account named ${org}${wrongApi}, so it can't hold the teams CODEOWNERS names. ${LOCAL_INSTEAD}`);
  if (!res.ok) return couldnt(`GitHub said ${res.status}${typeof body.message === "string" ? `: ${body.message}` : ""}`);
  if (body.type === "Organization") return [];
  if (body.type === "User") throw new InitError(`${org} is a GitHub user account, not an organization: it has no teams, so GitHub can't hold the teams CODEOWNERS names. ${LOCAL_INSTEAD}`);
  return couldnt(`GitHub called it a${typeof body.type === "string" ? ` ${body.type}` : "n account of no known kind"}`);
}

/**
 * The API of the GitHub that holds the repo, if init can tell: DOCSWORTH_GITHUB_API_URL, or
 * github.com's when the origin remote or the config's github.api_url says github.com. With
 * --repo alone it can't: the repo may be on GitHub Enterprise, where github.com's answer
 * about the org would be about someone else. Nor from another API only the config names: a
 * checked-out branch's config doesn't choose where the user's token goes.
 */
export function githubApiFor(root: string, opts: { fromRemote: boolean; env?: NodeJS.ProcessEnv }): string | null {
  const env = opts.env ?? process.env;
  if (env.DOCSWORTH_GITHUB_API_URL) return env.DOCSWORTH_GITHUB_API_URL;
  let configured: string | undefined;
  try {
    configured = existsSync(join(root, CONFIG_PATH)) ? loadConfig(root).github.api_url : undefined;
  } catch {
    configured = undefined;
  }
  if (configured && !isGithubApi(configured)) return null;
  return (configured || opts.fromRemote) ? GITHUB_API : null;
}

/** knowledge_root from a config already there, if it reads; undefined without one. */
function configuredRoot(root: string): string | undefined {
  if (!existsSync(join(root, CONFIG_PATH))) return undefined;
  try {
    return loadConfig(root).knowledge_root;
  } catch {
    return undefined; // init skips the file; lint will say what's wrong with it
  }
}

/**
 * `name` as `--knowledge-root` takes it (normalized), or why it can't: shared with
 * `freshness`, which offers init only a folder init will take.
 */
export function knowledgeRootCheck(name: string): { root: string } | { problem: string } {
  const parsed = ConfigSchema.shape.knowledge_root.safeParse(name);
  if (!parsed.success) return { problem: parsed.error.issues[0]!.message };
  if (/[\s#]/.test(parsed.data)) return { problem: "CODEOWNERS can't name a folder with a space or a # as init writes it; rename the folder" };
  return { root: parsed.data };
}

/**
 * The knowledge root, as the config spells it: --knowledge-root, else the config's, else
 * `knowledge`. Without either, a docs site's folder of pages is a choice init won't make:
 * it asks for one, before writing anything.
 */
function knowledgeRootFor(root: string, asked: string | undefined): string {
  const configured = configuredRoot(root);
  if (asked !== undefined) {
    const checked = knowledgeRootCheck(asked);
    if ("problem" in checked) throw new InitError(`--knowledge-root \`${asked}\` isn't usable: ${checked.problem}`);
    if (configured !== undefined && configured !== checked.root)
      throw new InitError(`--knowledge-root is ${checked.root}, but ${CONFIG_PATH} already says knowledge_root: ${configured}; init changes no file it didn't write: edit the config by hand`);
    return checked.root;
  }
  if (configured !== undefined || existsSync(join(root, CONFIG_PATH))) return configured ?? "knowledge";
  const site = siteIn(root);
  const docs = site && relative(root, site.docs).split(sep).join("/");
  if (site && docs && docs !== "knowledge" && ConfigSchema.shape.knowledge_root.safeParse(docs).success && countPages(site.docs) > 0)
    throw new InitError(`${site.config} builds a site from the pages in ${docs}/: pass --knowledge-root ${docs} to make them the knowledge base, or --knowledge-root knowledge to start one beside them`);
  return "knowledge";
}

function page(fm: Record<string, string>, body: string): string {
  return `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n${body}`;
}

/** `.knowledge/.gitignore`: local state that must never be committed. */
export const LOCAL_STATE_GITIGNORE = "# Written by Docsworth at runtime; never commit these.\nusage.jsonl\nmirror/\ncache/\naudit/\ngit/\ngit.tmp-*/\nwrite.lock*\n";

const WORKFLOW = ".github/workflows/knowledge.yml";

export function initRepo(root: string, opts: InitOptions): InitResult {
  // Before anything is written: a workflow naming a package we don't own would run a
  // stranger's code in the customer's CI, with a token that can push.
  const pkg = opts.package ?? PUBLISHED_PACKAGE;
  if (opts.ci && !ownedPackage(pkg))
    throw new InitError(`--ci would run \`${pkg}\`, which isn't a plain npm package and range we own (\`@scope/name@^1.2\`)`);
  const kr = knowledgeRootFor(root, opts.knowledgeRoot);
  // The workflow runs on changes under `${kr}/**`, a pattern: a name with a pattern character
  // would match some other folder, and lint would never run on this one.
  if (opts.ci && !existsSync(join(root, WORKFLOW)) && /[*?+[\]!]/.test(kr))
    throw new InitError(`the knowledge root \`${kr}\` has a character a workflow's paths filter reads as a pattern (* ? + [ ] !), so --ci can't write a workflow that runs when it changes; rename the folder, or init without --ci`);
  const firstRun = !existsSync(join(root, CONFIG_PATH));
  // One spelling, as the config's loader keeps it: GitHub reads a team's org in any case.
  const org = opts.org.toLowerCase();
  const today = formatDate(utcToday(opts.now));
  const res: InitResult = { created: [], skipped: [], hints: [], existingPages: countPages(join(root, kr)), firstRun };
  const write = (rel: string, content: string) => {
    const abs = join(root, rel);
    if (existsSync(abs)) return void res.skipped.push(rel);
    res.created.push(rel);
    if (opts.dryRun) return;
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  const base = { owner_team: opts.team, status: "canonical", last_verified: today };

  write(
    ".knowledge/config.yaml",
    [
      "# Docsworth configuration. See docs/format-spec.md in the Docsworth repo.",
      "format: 1",
      `knowledge_root: ${kr}`,
      "github:",
      `  org: ${org}`,
      opts.repo ? `  repo: ${opts.repo}` : "  # repo: owner/name   # set to make GitHub the ACL authority and enable PR tools",
      "sla:",
      "  due_soon_days: 14",
      "usage_log: true",
      "# session_pages: [page-id, ...]   # pages every Claude Code session is told to read by id when their subject comes up",
      "skills:",
      "  out_dir: skills",
      "",
    ].join("\n"),
  );

  // Runtime state the CLI and server write next to the config. None of it belongs in git:
  // the usage log names pages people read, the mirror holds copies of the old wiki.
  write(".knowledge/.gitignore", LOCAL_STATE_GITIGNORE);

  const existingCodeowners = CODEOWNERS_LOCATIONS.find((l) => existsSync(join(root, l)));
  if (existingCodeowners) {
    res.skipped.push(existingCodeowners);
    if (!new RegExp(`^/?${kr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`, "m").test(readFileSync(join(root, existingCodeowners), "utf8")))
      res.hints.push(`add \`/${kr}/ @${org}/${opts.team}\` to ${existingCodeowners}; every knowledge page needs exactly one owning team`);
  } else {
    write("CODEOWNERS", `# Knowledge ownership: exactly one team per path (enforced by \`docsworth lint\`).\n/${kr}/ @${org}/${opts.team}\n`);
  }

  // A root with pages is the team's: init adds none of its own (a site's nav may list every
  // page), and adopt gives theirs what Docsworth needs.
  if (res.existingPages > 0) {
    if (firstRun) res.hints.push(`${kr}/ already holds ${res.existingPages} page${res.existingPages === 1 ? "" : "s"}, so init writes none there: run \`docsworth adopt\` to give them the frontmatter Docsworth needs`);
  } else {
    write(
      `${kr}/index.md`,
      page(
        { title: "Engineering knowledge", id: "index", type: "guide", ...base, review_every: "90d", description: "Root map of this knowledge base. Agents read this first." },
        "# Engineering knowledge\n\nStart here. Each page has one owning team and a review date; agents only cite pages that are canonical and inside their review window.\n\n## Guides\n- [Writing and verifying pages](guides/writing-pages.md)\n\nSee also the [glossary](glossary.md).\n",
      ),
    );
    write(
      `${kr}/glossary.md`,
      page({ title: "Glossary", id: "glossary", type: "guide", ...base, review_every: "180d", description: "Acronyms and codenames." }, "# Glossary\n\n- **Canonical**: a page agents may cite, once it is verified within its review period.\n"),
    );
    write(
      `${kr}/guides/writing-pages.md`,
      page(
        { title: "Writing and verifying pages", id: "guide-writing-pages", type: "guide", ...base, review_every: "180d", description: "How to add, change and verify pages in this knowledge base." },
        [
          "# Writing and verifying pages",
          "",
          "## Adding a page",
          `1. Create a markdown file under \`${kr}/\` with the frontmatter fields \`title\`, \`id\`, \`type\`, \`status\`, \`owner_team\`, \`last_verified\` and \`review_every\`.`,
          `2. Runbooks go in \`${kr}/runbooks/\` with the sections *When to use*, *Steps*, *Checks* and *Rollback*, so they compile into agent skills.`,
          "3. Run `docsworth lint .` and open a pull request; the owning team in CODEOWNERS reviews it.",
          "",
          "## Keeping pages citable",
          "- A page is citable while `status: canonical` and today is on or before `last_verified + review_every`.",
          "- To re-verify, ask Claude Code to `verify` the page (owners only): it records the verification on the `docsworth/verifications` branch, with no PR. Or edit `last_verified` in a PR.",
          "- `docsworth stale .` lists overdue and unowned pages.",
          "",
        ].join("\n"),
      ),
    );
  }

  if (opts.ci) {
    const template = join(dirname(fileURLToPath(import.meta.url)), "../../templates/github/knowledge.yml");
    // JSON's string is a YAML one: a `"` in the folder's name stays inside it.
    const workflow = readFileSync(template, "utf8").replaceAll("__DOCSWORTH_PACKAGE__", pkg).replaceAll('"__KNOWLEDGE_ROOT__/**"', JSON.stringify(`${kr}/**`));
    write(WORKFLOW, workflow);
  }
  return res;
}

/** The files `docsworth init --local` would add to a folder. Their text, which the date and names go into, isn't used. */
export const initWouldAdd = (root: string): string[] => initRepo(root, { org: LOCAL_ORG, team: "docs", now: new Date(0), dryRun: true }).created;
