import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { canSee, visiblePages } from "./acl.js";
import { type Config, CONFIG_PATH, loadConfig } from "./config.js";
import { pageStatus } from "./gate.js";
import { IdentityError, IdentityProvider, LOCAL_IDENTITY } from "./identity.js";
import { isPage, loadRepo, parsePage, type Repo, served, walkMarkdown } from "./repo.js";
import type { PageType } from "./schema.js";

/** The pointer, or why there's none. */
export type SessionContext = { text: string } | { silent: string };

/**
 * The pointer for the knowledge repo at `root`, or why it says nothing. It reads the clone only:
 * its files, and the verification records git has (nothing fetched), so a session's start waits
 * on nothing remote.
 *
 *  - `DOCSWORTH_SESSION_CONTEXT=off`, or no `.knowledge/config.yaml`: nothing.
 *  - GitHub mode: only when what the server needs before it starts is here, checked as
 *    `IdentityProvider.fromEnv` checks it, offline: a token (`GITHUB_TOKEN`, `GH_TOKEN`, or
 *    the one `gh` has stored), not an installation token, sent to an API URL Docsworth sends
 *    tokens to. Without one the server refuses to start, and a pointer would send the agent
 *    to tools that aren't there. A revoked token can't be told offline; the counts come from
 *    the clone on this disk, which holds every page (`acl` isn't confidentiality, in
 *    docs/security-model.md).
 *  - No page a reader on no team sees: nothing.
 *  - More than `maxPages` markdown files: the pointer without counts or teams, which come
 *    from reading every page (about 0.7 s for 5,000 on a loaded laptop), too long for the
 *    start of a session. It says nothing of any page. It still speaks only once it has read
 *    a page a reader on no team sees (the first, nearly always), as the counted one does.
 *
 * A config that doesn't parse throws, as every command does; the hook catches it.
 *
 * The plugin's SessionStart hook imports this module alone from `dist/core`, whichever version of the CLI is there: this
 * name, its first two arguments and `text` are the plugin's to rely on.
 */
export function sessionContextAt(root: string, now: Date, env: NodeJS.ProcessEnv = process.env, maxPages = MAX_COUNTED): SessionContext {
  if (env.DOCSWORTH_SESSION_CONTEXT === "off") return { silent: "DOCSWORTH_SESSION_CONTEXT is off" };
  if (!existsSync(join(root, CONFIG_PATH))) return { silent: `no ${CONFIG_PATH} in ${root}` };
  const config = loadConfig(root);
  const problem = serverProblem(root, config, env);
  if (problem) return { silent: `the server couldn't start: ${problem}` };
  const files = walkMarkdown(join(root, config.knowledge_root));
  if (files.length > maxPages) {
    const seen = files.sort().some((abs) => {
      const page = parsePage(relative(root, abs).split(sep).join("/"), readFileSync(abs, "utf8"));
      return isPage(page) && page.status !== "deprecated" && canSee(page, LOCAL_IDENTITY);
    });
    return seen ? { text: pointer("more pages than it counts as a session starts") } : { silent: "no page that a reader on no team sees" };
  }
  const text = sessionContext(loadRepo(root, config, { now }), now);
  return text === null ? { silent: "no page that a reader on no team sees" } : { text };
}

/** Why the MCP server couldn't start for the repo at `root` (GitHub mode, as above), or null. */
export function serverProblem(root: string, config: Config, env: NodeJS.ProcessEnv): string | null {
  if (!config.github.repo) return null;
  try {
    IdentityProvider.fromEnv(config, env, {}, root);
    return null;
  } catch (err) {
    if (err instanceof IdentityError) return err.message;
    throw err;
  }
}

/** Past this many markdown files, the pointer doesn't read the pages to count them. */
export const MAX_COUNTED = 1500;

/**
 * The pointer a Claude Code session starts with (the plugin's SessionStart hook): that a team
 * knowledge base is connected, what it holds, and when to search it before the working tree.
 * The server's own instructions arrive seconds into a session, behind ToolSearch, after an
 * agent has already answered from the files it has (round 2's dogfood); this is in context
 * before the first turn.
 *
 * It's written offline, so it can't learn the caller's teams: it counts only the pages a reader
 * on no team sees (`LOCAL_IDENTITY`, through `visiblePages` like every read). In local mode
 * that's what the server serves; in GitHub mode, what every reader with repo access sees, an
 * undercount and never more. A team-only page reaches no count, type or team name.
 *
 * It holds no text a page's author chose: counts, page types (an enum), and the names of owner
 * teams that CODEOWNERS assigns a visible page to (slugs, `SLUG_RE`). A team only a page's
 * frontmatter names is counted, not named, so a page can't put words in every session's
 * context; CODEOWNERS is the repository's own, reviewed. No title, path or description.
 *
 * The one id it names is one the config's `session_pages` lists (`sessionPages`): an agent reads
 * what it's given by name (dogfood round 6: 10 of 11, against none for the counts alone), but a
 * page's own id is its author's words, which an instruction position must never hold. The config
 * is the repository's, as CODEOWNERS is.
 */
export function sessionContext(repo: Repo, now: Date): string | null {
  // As agents are answered: a draft whose change waits counts as its verified copy (local mode).
  const visible = visiblePages(repo, LOCAL_IDENTITY)
    .map((p) => served(repo, p))
    .filter((p) => p.status !== "deprecated");
  if (visible.length === 0) return null;
  const canonical = visible.filter((p) => p.status === "canonical");
  const status = new Map(visible.map((p) => [p, pageStatus(p, repo, now)]));
  const citable = canonical.filter((p) => status.get(p)!.citable).length;
  const assigned = new Set(visible.filter((p) => status.get(p)!.owned).map((p) => p.owner_team.toLowerCase()));
  const drafts = visible.length - canonical.length;

  const holds = [`${count(canonical.length, "canonical page")}${canonical.length ? ` (${byType(canonical.map((p) => p.type))})` : ""}`];
  if (canonical.length) holds.push(`${citable} citable now`);
  if (drafts) holds.push(count(drafts, "draft"));

  const named = sessionPages(repo, now).flatMap((s) => (s.named ? [`\`${s.id}\``] : []));
  return pointer(`${list(holds)}, owned by ${teams(visible.map((p) => p.owner_team), assigned)}`, named);
}

/**
 * Each id `session_pages` lists, in order, and whether the pointer names it: only a page a reader
 * on no team sees, as agents are answered from it (`served`), and citable now. Lint says why for
 * each one it leaves out.
 */
export function sessionPages(repo: Repo, now: Date): ({ id: string; named: true } | { id: string; named: false; why: string })[] {
  const visible = new Map(visiblePages(repo, LOCAL_IDENTITY).map((p) => [p.id, p]));
  return repo.config.session_pages.map((id) => {
    const file = visible.get(id);
    if (!file) {
      // Only lint reads `why`; the pointer names nothing it leaves out.
      const hidden = repo.byId.get(id);
      return { id, named: false, why: hidden ? `only team \`${hidden.acl}\` may read it (its acl)` : "no page has that id" };
    }
    const page = served(repo, file);
    if (page.status !== "canonical") return { id, named: false, why: `it's ${page.status === "draft" ? "a draft" : page.status}` };
    const status = pageStatus(page, repo, now);
    if (!status.citable) return { id, named: false, why: `it isn't citable now (${status.gate_reason})` };
    return { id, named: true };
  });
}

/** The pointer, saying what the knowledge base holds (`holds`) and naming the pages the config picks (`named`). */
function pointer(holds: string, named: string[] = []): string {
  return (
    `A team knowledge base is connected through the Docsworth plugin (its \`docsworth\` MCP server): ${holds}. ` +
    "Search it first, with its `search` tool and then `read`, for what this working tree doesn't hold: how other teams' services work, procedures that span repositories, and ops runbooks (deploys, rollbacks, incidents, production access). " +
    (named.length ? `The team picked these pages for every session (\`read\` one by its id when its subject comes up): ${list(named)}. ` : "") +
    'If its tools aren\'t loaded yet, find them with ToolSearch ("docsworth"). ' +
    "Cite a page only after `read` shows it citable."
  );
}

const TYPE_NAMES: Record<PageType, [string, string]> = {
  runbook: ["runbook", "runbooks"],
  service: ["service page", "service pages"],
  guide: ["guide", "guides"],
  policy: ["policy", "policies"],
  adr: ["ADR", "ADRs"],
};

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** "9 runbooks, 4 service pages and 3 guides", most first. */
function byType(types: PageType[]): string {
  const tally = new Map<PageType, number>();
  for (const t of types) tally.set(t, (tally.get(t) ?? 0) + 1);
  const ordered = [...tally].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return list(ordered.map(([t, n]) => `${n} ${TYPE_NAMES[t][n === 1 ? 0 : 1]}`));
}

/**
 * At most eight owner teams by name, each one CODEOWNERS assigns (`assigned`): the rest, and a
 * long name, are only counted.
 */
function teams(owners: string[], assigned: ReadonlySet<string>): string {
  const all = [...new Set(owners.map((t) => t.toLowerCase()))].sort();
  const named = all.filter((t) => assigned.has(t) && t.length <= 40).slice(0, 8);
  const rest = all.length - named.length;
  return list([...named, ...(rest ? [`${count(rest, "other team")}`] : [])]);
}

/** "a", "a and b", "a, b and c". */
function list(items: string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
