import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { isRecord } from "./naming.js";
import { matchRule } from "./codeowners.js";
import { type Config, CONFIG_PATH } from "./config.js";
import { pageStatus } from "./gate.js";
import { type GitHubClient, GitHubError } from "./github.js";
import { EXTERNAL, linkFault, linkPath, pageLinks, shownPath, siteRoute } from "./links.js";
import { asLine, collectionAt, defOf, noSuchField, valueOf } from "./page-fields.js";
import { startsWithDetails } from "./opening.js";
import { pageTemplates } from "./page-templates.js";
import { printable } from "./printable.js";
import { folderIndex, type Page, type Repo, served } from "./repo.js";
import { sessionPages } from "./session-context.js";
import { replacedBy } from "./superseded.js";
import { tokenApi, urlForError } from "./url.js";
import { COPIES_DIR } from "./verified-copies.js";
import { CODE_NAMES_NO_FILE } from "./source-rules.js";

export type Severity = "error" | "warning";
export interface Diagnostic {
  severity: Severity;
  path: string;
  rule: string;
  message: string;
}

export interface LintResult {
  diagnostics: Diagnostic[];
  errors: number;
  warnings: number;
  pages: number;
}

// Directories whose pages must be a given type; elsewhere any type is fine.
const DIR_TYPES: Record<string, string> = { runbooks: "runbook", decisions: "adr", services: "service" };
const ADR_FILENAME = /^ADR-\d{4}-[a-z0-9-]+\.md$/;

/** Lint a loaded knowledge repo. Errors fail CI; warnings never do (e.g. overdue pages). */
// Links as CommonMark reads them (R8: none in code or HTML, reference links through their
// definitions), relative ones only, as written apart from encoding, without query or fragment.
function lintedLinks(body: string): string[] {
  return pageLinks(body)
    .filter((d) => d && !EXTERNAL.test(d))
    .map(linkPath)
    .filter(Boolean);
}

/** Does `page` only list `to`, retired or not: as a glossary, or as the index of the folder it's in (`ops/index.md`, or `ops.md` beside `ops/`)? */
function lists(page: Page, to: Page): boolean {
  const name = posix.basename(page.path);
  const folder = /^(?:index|readme)\.md$/i.test(name) ? posix.dirname(page.path) : page.path.slice(0, -".md".length);
  return /^glossary\.md$/i.test(name) || to.path.startsWith(`${folder}/`);
}

/** A page that lists others or terms, which its title says enough of. */
const LISTING = /^(?:index|readme|glossary)\.md$/i;

export function lintRepo(repo: Repo, now: Date): LintResult {
  const out: Diagnostic[] = [];
  const err = (path: string, rule: string, message: string) => out.push({ severity: "error", path, rule, message });
  const warn = (path: string, rule: string, message: string) => out.push({ severity: "warning", path, rule, message });
  const root = repo.config.knowledge_root;
  const extraFields = new Set(repo.config.frontmatter.extra_fields);

  let folders: Map<string, { path: string }[]> | undefined;
  /** The pages of each folder, sorted out once, for the first link to one. */
  const inFolders = () => {
    if (!folders) {
      folders = new Map();
      for (const p of [...repo.pages, ...repo.invalid]) {
        const there = folders.get(posix.dirname(p.path));
        there ? there.push(p) : folders.set(posix.dirname(p.path), [p]);
      }
    }
    return folders;
  };

  // Repo-level structure.
  if (!repo.codeowners.path) err("CODEOWNERS", "codeowners-missing", "no CODEOWNERS file (.github/, root or docs/)");
  for (const e of repo.codeowners.errors) err(repo.codeowners.path ?? "CODEOWNERS", "codeowners-syntax", `line ${e.line}: ${e.message}`);
  if (!folderIndex([...repo.pages, ...repo.invalid].filter((p) => posix.dirname(p.path) === root)))
    err(`${root}/index.md`, "index-missing", "the root map agents read first is missing: add it, or a README.md there");
  if (!repo.byPath.has(`${root}/glossary.md`)) warn(`${root}/glossary.md`, "glossary-missing", "no glossary for acronyms and codenames");

  // Local mode: a verified copy no page is answered from (left by a hand edit, a crash, or a page
  // gone). It's never served; it's said, so a person can remove it or see why it isn't.
  for (const c of repo.copies ?? [])
    warn(c.path, "verified-copy-orphan", c.path === COPIES_DIR ? `the verified copies' directory ${c.problem}` : `a verified copy agents aren't answered from: ${c.problem}`);

  // The team's own page templates: what Capture doesn't offer, and why.
  for (const t of pageTemplates(repo).problems) (t.offered ? warn : err)(t.path, "template", t.offered ? t.problem : `not offered as a template: ${t.problem}`);

  // policy.admins: the team that must approve changes to the config and to CODEOWNERS
  // itself. Checked against the winning (last matching) rule, as GitHub applies it. It
  // only binds when branch protection requires code-owner review; lint can't see that.
  const admins = repo.config.policy.admins;
  if (admins) {
    const org = repo.config.github.org;
    for (const target of [CONFIG_PATH, repo.codeowners.path ?? "CODEOWNERS"]) {
      const rule = matchRule(repo.codeowners, target);
      const teams = (rule?.owners ?? []).filter((o) => o.kind === "team" && o.org === org).map((o) => o.team);
      if (!rule || !teams.includes(admins)) {
        const found = rule ? `line ${rule.line} names ${rule.owners.map((o) => o.raw).join(" ") || "no owners"}` : "no rule matches it";
        err(target, "policy-admins", `policy.admins is \`${admins}\`, but CODEOWNERS doesn't make @${org}/${admins} the owner of ${target} (${found}); add \`/${target} @${org}/${admins}\` as the last line`);
      } else if (rule.owners.length > 1)
        // Any one code owner's approval satisfies GitHub, so a co-owner bypasses the admins.
        err(target, "policy-admins", `CODEOWNERS line ${rule.line} also lets ${rule.owners.filter((o) => o.raw !== `@${org}/${admins}`).map((o) => o.raw).join(" ")} approve changes to ${target}; @${org}/${admins} must be its only owner`);
    }
  }

  // session_pages: each listed page the plugin's session pointer leaves out, and why. A warning,
  // not an error: whether a page is citable changes with the date.
  for (const s of sessionPages(repo, now))
    if (!s.named) warn(CONFIG_PATH, "session-pages", `session_pages lists \`${s.id}\`, which the session pointer leaves out: ${s.why}`);

  // A collection no page is in: its folder may be named from the wrong place, or have moved.
  const collections = repo.config.collections;
  for (const { folder } of collections)
    if (![...repo.pages, ...repo.invalid].some((p) => p.path.startsWith(`${root}/${folder}/`)))
      warn(CONFIG_PATH, "collections", `collections names \`${folder}\`, where there's no page: a folder is given by its path under ${root}/`);

  // Local runtime state inside the checkout must be ignored by git, or one `git add -A`
  // commits the usage log (pages people read) or the mirror (copies of the old wiki).
  // Only the stores this config turns on, so a repo without them gets no noise.
  const mirrorDir = repo.config.mirror.out_dir.replace(/\/+$/, "");
  // A store is checked when the config turns it on, or when its files are on disk anyway
  // (the setting was switched off later, but the old files can still be committed).
  const present = (rel: string) => existsSync(join(repo.root, rel));
  const stores = [
    ...(repo.config.usage_log || present(".knowledge/usage.jsonl") ? [{ probe: ".knowledge/usage.jsonl", path: ".knowledge/usage.jsonl", what: ".knowledge/usage.jsonl" }] : []),
    ...(repo.config.mirror.sources.length || present(mirrorDir) ? [{ probe: `${mirrorDir}/x.md`, path: mirrorDir, what: `${repo.config.mirror.out_dir} (the mirror cache)` }] : []),
  ];
  for (const s of stores) {
    // An ignore rule doesn't untrack: files committed before it keep being committed.
    // Tracked is the worse state, so it's the one reported.
    const ls = spawnSync("git", ["-C", repo.root, "ls-files", "--", s.path], { encoding: "utf8" });
    if (ls.status !== 0) continue; // not a git checkout: nothing can be committed
    const tracked = ls.stdout.trim();
    if (tracked) {
      warn(s.path, "local-state-tracked", `${s.what} is already tracked by git (${tracked.split("\n").length} file(s)); untrack it with \`git rm -r --cached ${s.path}\``);
      continue;
    }
    const r = spawnSync("git", ["-C", repo.root, "check-ignore", "-q", s.probe], { encoding: "utf8" });
    if (r.status === 1) warn(".gitignore", "local-state-tracked", `${s.what} is not ignored by git; add it to .gitignore (docsworth init writes .knowledge/.gitignore for this)`);
  }

  // Frontmatter that failed validation.
  for (const inv of repo.invalid) for (const issue of inv.issues) err(inv.path, "frontmatter", issue.message);

  // Duplicate ids, across valid and invalid pages alike.
  const seen = new Map<string, string>();
  for (const p of [...repo.pages, ...repo.invalid]) {
    if (!p.id) continue;
    const first = seen.get(p.id);
    if (first) err(p.path, "duplicate-id", `id \`${p.id}\` is already used by ${first}`);
    else seen.set(p.id, p.path);
  }

  // The routes pages' slugs and ids give them, once, when a link first needs them.
  let aliasMap: Map<string, string[]> | undefined;
  const aliases = (route: string) => {
    if (!aliasMap) {
      aliasMap = new Map();
      for (const p of repo.pages) {
        const r = siteRoute(p.path.slice(root.length + 1), p.slug, p.id);
        if (r !== null) aliasMap.set(r, [...(aliasMap.get(r) ?? []), p.path]);
      }
    }
    return aliasMap.get(route) ?? [];
  };

  for (const page of repo.pages) {
    const status = pageStatus(page, repo, now);
    if (status.ownership_problem) err(page.path, "ownership", status.ownership_problem);

    const current = served(repo, page).status === "canonical";
    const retired = new Map<Page, string>(); // each retired page it links to, by its first link
    for (const path of lintedLinks(page.body)) {
      // Under the knowledge root a link names a page or an attachment. A directory or a file
      // with no extension names no page redaction could recognize (a Docusaurus route, say).
      const { target, fault, pages } = linkFault(repo.root, root, page.path, path, { aliases, staticDirs: repo.config.static_dirs });
      const link = shownPath(path);
      const to = repo.byPath.get(target);
      if (to?.status === "deprecated" && !retired.has(to)) retired.set(to, link);
      if (fault === "missing") err(page.path, "broken-link", `link to \`${link}\` does not resolve (${target})`);
      else if (fault === "directory") {
        const at = link.replace(/\/+$/, "");
        const index = folderIndex(inFolders().get(target.replace(/\/+$/, "")) ?? []);
        const instead = index ? `link its index (\`${at}/${posix.basename(index.path)}\`)` : `link a page in it (\`${at}/….md\`), or give it a \`README.md\` or an \`index.md\` and link that`;
        err(page.path, "broken-link", `link to \`${link}\` names a directory, not a page; ${instead}`);
      }
      else if (fault === "extensionless")
        err(page.path, "broken-link", `link to \`${link}\` names a file with no extension, not a page; link a page (\`.md\`) or an attachment`);
      else if (fault === "route")
        err(page.path, "broken-link", `link to \`${link}\` names ${target}, outside the knowledge root, and on a docs site the page ${pages!.join(" or ")}: link the one you mean, with its extension`);
    }

    // A page agents cite that sends its reader to one they won't. A record says what was so then, and the page that replaced
    // a retired one links it to say so.
    if (current && !isRecord({ path: page.path, page }))
      for (const [to, link] of retired) {
        const by = replacedBy(repo, to).pages;
        if (by.includes(page) || page.supersedes?.includes(to.id) || lists(page, to)) continue;
        const instead = by.length ? `link ${by.map((p) => `\`${p.id}\``).join(" or ")}, which replaced it` : "no page says that it replaces it. If this one does, list it in `supersedes`; if not, link another, or take the link out";
        warn(page.path, "retired-link", `link to \`${link}\` leads to a retired page (\`${to.id}\`): ${instead}`);
      }

    for (const id of page.supersedes ?? [])
      if (!seen.has(id)) warn(page.path, "supersedes-unknown", `supersedes \`${id}\`, which is not a page in this repo`);
    const by = current ? replacedBy(repo, page).pages : [];
    if (by.length)
      warn(
        page.path,
        "superseded-canonical",
        `replaced by ${by.map((p) => `\`${p.id}\``).join(", ")} but still canonical, so agents can cite both: set \`status: deprecated\`, or take \`${page.id}\` out of the \`supersedes\` that lists it`,
      );
    // An imported draft is laid out by `import` (a database's table, a row's properties): not until its team has made it theirs.
    const imported = page.status === "draft" && ["notion_id", "confluence_id"].some((id) => page.unknownFields.includes(id));
    if (page.status !== "deprecated" && !imported && !LISTING.test(posix.basename(page.path)) && !isRecord({ path: page.path, page }) && startsWithDetails(page))
      warn(page.path, "no-opening", "starts with its details: say what the page is for in its first sentence, or in its `description`");
    for (const f of page.unknownFields) if (!extraFields.has(f)) warn(page.path, "unknown-field", `unknown frontmatter field \`${f}\``);
    // Never an error: a value decides nothing that's served or cited, and one that doesn't fit shows as it's written.
    const collection = collectionAt(collections, page.path.slice(root.length + 1));
    // Outside a collection, a site generator's `fields` are its own.
    const theirs = !collection && extraFields.has("fields");
    if (page.fieldsProblem && !theirs) warn(page.path, "fields", page.fieldsProblem);
    else if (page.fields && !collection && !theirs) warn(page.path, "fields", "no collection in .knowledge/config.yaml has this page, so its `fields` aren't shown");
    for (const [name, written] of collection ? Object.entries(page.fields ?? {}) : []) {
      const def = defOf(collection!, name);
      const read = def && valueOf(def, written);
      if (!def) warn(page.path, "fields", noSuchField(collection!, name));
      else if (read && "problem" in read) warn(page.path, "fields", `\`fields.${name}\` is \`${asLine(written).slice(0, 100)}\`, and ${read.problem}`);
    }
    // A malformed `sources` (or one naming this repo) fails lint, though the page is served.
    if (page.sourcesProblem) err(page.path, "sources", page.sourcesProblem);
    if (page.truthProblem) err(page.path, "source_of_truth", page.truthProblem);
    else if (page.source_of_truth === "code" && !page.sources?.length && !page.sourcesProblem) err(page.path, "source_of_truth", CODE_NAMES_NO_FILE);

    const dir = page.path.slice(root.length + 1).split("/")[0] ?? "";
    const wantType = DIR_TYPES[dir];
    if (wantType && page.type !== wantType) warn(page.path, "type-dir", `pages under ${dir}/ should be type: ${wantType}`);
    if (page.type === "adr" && dir === "decisions" && !ADR_FILENAME.test(posix.basename(page.path)))
      warn(page.path, "adr-filename", "ADR files are named ADR-0001-<slug>.md");

    if (page.status === "canonical" && status.sla.state === "overdue")
      warn(page.path, "overdue", `past review date (due ${status.sla.due}); @${repo.config.github.org}/${page.owner_team} should verify it`);
  }

  const errors = out.filter((d) => d.severity === "error").length;
  return { diagnostics: out, errors, warnings: out.length - errors, pages: repo.pages.length + repo.invalid.length };
}

export function formatDiagnostics(result: LintResult): string {
  // Paths and messages quote what pages hold: printed escaped, one diagnostic to a line.
  const lines = result.diagnostics.map((d) => `${printable(d.path)}: ${d.severity} [${d.rule}] ${printable(d.message)}`);
  lines.push(`${result.pages} pages, ${result.errors} errors, ${result.warnings} warnings`);
  return lines.join("\n");
}

/** `result` with `extra` added, and counted. */
export function withDiagnostics(result: LintResult, extra: Diagnostic[]): LintResult {
  const errors = result.errors + extra.filter((d) => d.severity === "error").length;
  return { ...result, diagnostics: [...result.diagnostics, ...extra], errors, warnings: result.diagnostics.length + extra.length - errors };
}

/**
 * The API lint may send a token to, to ask about teams: DOCSWORTH_GITHUB_API_URL, else
 * github.com's. Not another one only the config's github.api_url names: lint runs on branches
 * under review, and a branch's config mustn't choose where the reviewer's token goes.
 */
export function teamsApi(config: Config, env: NodeJS.ProcessEnv = process.env): { url: string } | { why: string } {
  const url = tokenApi(config.github.api_url, env);
  if (url) return { url };
  return { why: `the config's github.api_url, ${urlForError(config.github.api_url!)}, isn't github.com's API, and lint sends a token only there or to DOCSWORTH_GITHUB_API_URL: set DOCSWORTH_GITHUB_API_URL to the config's github.api_url to check the teams there` };
}

/**
 * GitHub mode only: the CODEOWNERS teams GitHub would ignore. It assigns a code owner only
 * from a team that exists, is visible, and can write to the repo; otherwise no one's review
 * is asked for on that team's pages, and nothing says so (dogfood finding 11). One list of
 * the org's teams, from a member's token, settles which exist; then each team's permission.
 * What GitHub confirms is an error. What it can't be asked is one warning, never a failure:
 * no token, a token without read:org, a non-member's, an API only the config names (`noClient`
 * says which, when there's no client for a reason other than no token), or no answer.
 */
export async function lintTeams(repo: Repo, github: GitHubClient | null, noClient?: string): Promise<Diagnostic[]> {
  const slug = repo.config.github.repo;
  const org = repo.config.github.org;
  const path = repo.codeowners.path ?? "CODEOWNERS";
  // The teams of the org on the rules that own a page (the last match, as GitHub applies them),
  // and the config and CODEOWNERS themselves: a code repo's other teams are someone else's.
  const owned = [...repo.pages.map((p) => p.path), ...repo.invalid.map((p) => p.path), CONFIG_PATH, path];
  const rules = [...new Set(owned.map((p) => matchRule(repo.codeowners, p)).filter((r) => r !== null))].sort((a, b) => a.line - b.line);
  const firstLine = new Map<string, number>(); // team → the first such CODEOWNERS line naming it
  for (const rule of rules)
    for (const o of rule.owners) if (o.kind === "team" && o.org === org && !firstLine.has(o.team!)) firstLine.set(o.team!, rule.line);
  if (!slug || firstLine.size === 0) return [];

  const unchecked = (why: string): Diagnostic[] => [{ severity: "warning", path, rule: "teams-unchecked", message: `couldn't ask GitHub about the CODEOWNERS teams (${why}); \`lint --offline\` skips this` }];
  if (!github) return unchecked(noClient ?? "no GitHub token: set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`");
  const said = (err: unknown) => (err instanceof GitHubError && err.status ? `GitHub said ${err.status}` : (err as Error).message);

  let teams: { slug: string; privacy?: string }[];
  try {
    teams = await github.paginate(`/orgs/${encodeURIComponent(org)}/teams`);
  } catch (err) {
    if (!(err instanceof GitHubError) || (err.status !== 403 && err.status !== 404) || err.rateLimited) return unchecked(err instanceof GitHubError ? err.message : said(err));
    // A user account has no teams, and GitHub has no org of that name: which, if either?
    let kind: unknown;
    try {
      kind = (await github.request<{ type?: unknown }>("GET", `/users/${encodeURIComponent(org)}`)).data?.type;
    } catch (inner) {
      if (inner instanceof GitHubError && inner.status === 404)
        return [{ severity: "error", path: CONFIG_PATH, rule: "github-org", message: `GitHub has no account named ${org}, so GitHub assigns no CODEOWNERS team of it; use local mode (no github.repo), or a repo an organization owns` }];
      return unchecked(said(inner));
    }
    if (kind === "User")
      return [{ severity: "error", path: CONFIG_PATH, rule: "github-org", message: `github.org ${org} is a GitHub user account, which has no teams, so GitHub assigns no CODEOWNERS team of it; use local mode (no github.repo), or a repo an organization owns` }];
    return unchecked(`GitHub said ${err.status} listing ${org}'s teams: ${err.message.replace(/^GitHub GET \S+ → \d+: /, "")}; a token of a member of ${org} with read:org can`);
  }
  // An org with no teams is rarer than a token that sees none of them.
  if (teams.length === 0) return unchecked(`GitHub listed no teams in ${org}: a token that can't see them, or an org with none`);
  // A team's 404 below means "no access" only if this token can see the repo.
  try {
    await github.getRepo(slug);
  } catch (err) {
    return unchecked(`no access to ${slug} with this token: ${said(err)}`);
  }

  const shown = new Map(teams.map((t) => [t.slug.toLowerCase(), t]));
  const out: Diagnostic[] = [];
  const err = (rule: string, line: number, message: string) => out.push({ severity: "error", path, rule, message: `line ${line}: ${message}` });
  for (const [team, line] of firstLine) {
    const t = shown.get(team);
    if (!t) err("team-missing", line, `@${org}/${team} isn't a team in ${org} that GitHub shows (no such team, or a secret one), so GitHub assigns no code owner from it; create it, fix the name, or make it visible`);
    else if (t.privacy === "secret") err("team-secret", line, `@${org}/${team} is a secret team, and GitHub assigns code owners only from visible ones; make it visible`);
    else {
      let push: boolean | null;
      try {
        push = await github.teamCanPush(org, team, slug);
      } catch (e) {
        return [...out, ...unchecked(`${said(e)} on @${org}/${team}'s access to ${slug}`)];
      }
      if (push === false) err("team-no-write", line, `@${org}/${team} can read ${slug} but not write to it, so GitHub assigns no code owner from it; give it write access`);
      if (push === null) err("team-no-write", line, `@${org}/${team} has no access to ${slug}, so GitHub assigns no code owner from it; give it write access`);
    }
  }
  return out;
}
