/**
 * Everything Docsworth pro may use of core, and nothing else. Pro imports core only through
 * this file, which a test holds to the list below: pro is another package, and this is the
 * one entry point the CLI exports to it.
 *
 * HOST_API is the contract's version. Pro declares the version it was built for, and the
 * CLI refuses a pro built for another, with a message naming both, rather than failing
 * somewhere inside a command. The check is equality, so raise it whenever the contract
 * changes at all: a name here added, removed or changed in meaning, or what the CLI and
 * pro expect of each other (ProCommands, CommandContext, pro's entry points).
 * 2: pro's commands behind ProCommands, and the names they use (pro-split step 2).
 * 3: buildNewPage, NEW_PAGE_PREFIX and slugify: promote builds its page with core's builder,
 *    which draft_page shares.
 * 4: KnowledgeService.read leaves out a page's text when the page isn't citable, unless
 *    include_stale.
 * 5: AuditEvent's kind gains "pairing": serve records each step of pairing the extension.
 * 6: Page gains `sources` and `sourcesProblem`, and KnowledgeService.verify moves each source's
 *    pin and reports where they went (`sources` in its result), each moved pin with whether
 *    its file changed (`change`).
 * 7: IdentityProvider.fromEnv, resolveToken and sourcesClient take the knowledge repo's root,
 *    whose git config may pin the GitHub account; pro passes it.
 * 8: team mode. ProCommands.accessReview takes `serverAccount`, a team server's account to check;
 *    GitHubClient gains listOrgTeams and getOrgMembership, and getRuleset's bypass actors carry
 *    their actor_id. AuditEvent's kind gains "team" (each step of a personal token's life), and
 *    AuditActor gains `token` (a personal token's id) and `via: "team"`.
 * 9: team mode's people. KnowledgeService takes a person's TeamWrites (team mode's writes, as the
 *    server's account), and ui_page_prs says of each PR whether it's the caller's (`yours`);
 *    GitHubClient gains getUserByLogin and getUserById.
 * 10: GitHubClient.getUserPermissionFor names the user's role (`role`), and GITHUB_LOGIN, the
 *    rule for a GitHub login, is here: pro's access review uses both.
 * 11: listChanged, whose StaleEntry has the reason "changed": the digest lists the pages that
 *    changed since they were verified.
 * 12: readSources, its PageSourceReport, and printable for the paths it gives: the digest lists the
 *    pages whose source changed, and ProCommands.digest takes `sources`, false for `--no-sources`.
 * 13: channelViews and its ChannelView: which pages a Slack channel may be told of, and a page's text
 *    as it may be shown there.
 * 14: readSources takes its options by name, `texts` among them, with which a changed source's report
 *    carries the file's text at its pin and now.
 * 15: a source can be a file of the knowledge repo itself (`own` in readSources' report), whose path
 *    names that repo's pages as a title does: a channel is told it only as ChannelView.text gives it.
 * 16: AuditActor gains `confirmed: false`, and Identity `unconfirmed`: a call answered while GitHub couldn't
 *    be reached (`policy.github_unreachable`), whose login is the last one it confirmed.
 * 17: how long a flag has waited: readSources takes `when`, sourceWait gives a page's from its report, waiting from a day, waitingText says one;
 *    listProblems, whose entries have it too; changedLately, which pages the default branch changed in some days. The digest lists
 *    problems, and tells a second team of what nobody answered (`digest.backup` in the config).
 * 18: guests: Identity and AuditActor gain `guest`, someone on a team server with no GitHub account, whose login is
 *    null, and the config `policy.guests`.
 */
import type { AuditActor, AuditLog, AuditSink } from "./audit-log.js";
import type { Config } from "./config.js";
import type { Coverage } from "./coverage.js";
import type { MirrorPage } from "./mirror-view.js";
import type { Repo } from "./repo.js";
import type { PageType } from "./schema.js";

export const HOST_API = 18;

export { canSee, type Identity, visiblePages } from "./acl.js";
export { type AuditActor, type AuditEvent, type AuditLog, type AuditSink, actorOf, resolveAuditDir, writeAll } from "./audit-log.js";
export { type ChannelView, channelViews } from "./channel-view.js";
export { matchRule, resolveTeamOwner } from "./codeowners.js";
export { type Config, CONFIG_PATH, ConfigError } from "./config.js";
export { computeCoverage, type Coverage, type CoverageRow } from "./coverage.js";
export { formatDate, parseDuration, subtractDuration, utcToday } from "./duration.js";
export { isUserError, UserError } from "./errors.js";
export { splitFrontmatter } from "./frontmatter.js";
export { pageStatus } from "./gate.js";
export { type FetchLike, type GitHubClient, GitHubError } from "./github.js";
export { GITHUB_LOGIN, IdentityProvider, LOCAL_IDENTITY, resolveToken } from "./identity.js";
export { INSTRUCTIONS, readDescription, searchDescription } from "./mcp/text.js";
export { buildNewPage, NEW_PAGE_PREFIX, slugify } from "./new-page.js";
export { printable } from "./printable.js";
export {
  canonicalDir,
  loadMirror,
  lstatExists,
  MIRROR_SOURCES,
  type MirrorPage,
  type MirrorSource,
  mirrorRecordPath,
  ownedFiles,
  ownedSpaceFiles,
  readOwned,
  sha256,
} from "./mirror-view.js";
export { isPage, type Page, parsePage, type Repo, resolveLink } from "./repo.js";
export { ACL_INTERNAL, type PageType } from "./schema.js";
export { SearchIndex, snippet, tokenize } from "./search.js";
export { KnowledgeService, ToolError } from "./service.js";
export { type ProblemEntry, listProblems, problemsUnread } from "./problems.js";
export { changedLately, type PageSourceReport, readSources, sourceWait } from "./sources.js";
export { listChanged, listStale, type StaleEntry } from "./stale.js";
export { insecureUrl, urlForError } from "./url.js";
export { type Waiting, waiting, waitingText } from "./waiting.js";
export { openPagePr, type PrResult } from "./writes.js";

// The contract's own types: what the CLI expects of pro, owned here so the CLI never
// imports a pro type.

/** A source of mirrored pages (Confluence, Notion): pro's connectors implement it. */
export interface Connector {
  readonly source: MirrorPage["source"];
  readonly space: string;
  pages(): AsyncIterable<MirrorPage>;
  /** Pages the token can see but which carry read restrictions (never mirrored). */
  readonly skippedRestricted: string[];
  readonly requestCount: number;
}

/** The systems the benchmark compares. */
export type SystemName = "diy" | "ungated" | "gated";

/** What a pro command gets from the CLI that runs it. */
export interface CommandContext {
  /** "Now" for every SLA computation (`--as-of` pins it). */
  now(): Date;
  repoAt(dir: string | undefined): Repo;
  /** Who ran a local command, for audit events with no GitHub identity. */
  cliActor(): AuditActor;
  /** The repo's audit log: the core file sink, plus pro's HTTP sink if configured. */
  openAuditLog(root: string, config: Config): Promise<AuditLog | null>;
  /** The change happened but its outcome isn't in a required log: say so, exit 3. */
  auditDegraded(err: unknown, what: string): void;
  /** An environment variable the command can't run without (a ConfigError if unset). */
  requireEnv(name: string): string;
}

/**
 * Pro's commands. The CLI defines each one (its name, arguments, options and help, so help
 * reads the same without pro) and calls these for what it does.
 */
export interface ProCommands {
  /** `coverage --html`: the dashboard for coverage the CLI computed. */
  coverageHtml(ctx: CommandContext, coverage: Coverage, repo: Repo, file: string): Promise<void>;
  digest(ctx: CommandContext, dir: string, opts: { team?: string; send?: boolean; json?: boolean; sources: boolean }): Promise<void>;
  compile(ctx: CommandContext, dir: string, opts: { out?: string; check?: boolean; markStale?: boolean; dryRun?: boolean; includeRestricted?: boolean }): Promise<void>;
  mirror(ctx: CommandContext, dir: string, opts: { source?: string }): Promise<void>;
  mirrorPurge(ctx: CommandContext, dir: string, opts: { source?: string }): Promise<void>;
  promote(ctx: CommandContext, mirrorId: string, dir: string, opts: { ownerTeam: string; type: PageType; id?: string; dir?: string; dryRun?: boolean }): Promise<void>;
  benchRun(ctx: CommandContext, dir: string, opts: { questions?: string; out?: string; systems?: string; model: string; limit?: number; concurrency: number; label: string }): Promise<void>;
  benchScore(ctx: CommandContext, dir: string): Promise<void>;
  audit(ctx: CommandContext, dir: string, opts: { bench?: string; out: string; title: string }): Promise<void>;
  accessReview(ctx: CommandContext, dir: string, opts: { members?: boolean; format: string; serverAccount?: string }): Promise<void>;
  usageReport(ctx: CommandContext, dir: string, opts: { since: string; auditDir?: string }): Promise<void>;
  /** The HTTP audit sink, if `audit_http` is configured (null if it isn't). */
  httpSinkFromRepo(root: string): Promise<AuditSink | null>;
}
