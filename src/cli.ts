#!/usr/bin/env node
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError, Option } from "commander";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AdoptError, adoptRepo, repoPaths } from "./core/adopt.js";
import { actorOf, createAuditLog, type AuditLog, stateDir } from "./core/audit-log.js";
import { changedSinceVerified } from "./core/changed-since.js";
import { type Config, CONFIG_PATH, ConfigError, loadConfig } from "./core/config.js";
import { computeCoverage, formatCoverage } from "./core/coverage.js";
import { parseDate } from "./core/duration.js";
import { adoptionLines, formatFreshness, freshness } from "./core/freshness.js";
import { GitHubClient } from "./core/github.js";
import { checkTokenAccount, IdentityError, IdentityProvider, type ResolvedToken, resolveTokenFrom } from "./core/identity.js";
import { checkGithubOrg, githubApiFor, githubRemote, initRepo, LOCAL_ORG, localTeamLines, missingOrgMessage } from "./core/init.js";
import { LocalFileError, localIdentity } from "./core/local-identity.js";
import { inWorkTree, localOnlyRepo } from "./core/git.js";
import { folderWrite, settled, snapshotIfKept, unlock } from "./core/store.js";
import { formatDiagnostics, lintRepo, lintTeams, teamsApi, withDiagnostics } from "./core/lint.js";
import { auditTransport } from "./core/mcp/audit-transport.js";
import { createMcpServer } from "./core/mcp/server.js";
import { policySummary } from "./core/policy.js";
import { loadRepo } from "./core/repo.js";
import { EXTENSION_ID } from "./core/serve/auth.js";
import { pairingAsk, sanitizeLabel } from "./core/serve/dialog.js";
import { maybeOpen, openInBrowser } from "./core/serve/open-browser.js";
import { RebuildingIdentity } from "./core/serve/rebuilding-identity.js";
import { ManagedRepo, type Stoppable } from "./core/serve/repo-host.js";
import { DEFAULT_PORT, startServer } from "./core/serve/server.js";
import { SessionTable } from "./core/serve/sessions.js";
import { loadToken } from "./core/serve/token.js";
import { ServiceClient, waitForServer } from "./core/service/client.js";
import * as answers from "./core/service/answers.js";
import * as service from "./core/service/commands.js";
import { managerFor, runSync } from "./core/service/manager.js";
import { serviceStateDir } from "./core/service/paths.js";
import { pageLinkAt, readRegistry } from "./core/service/registry.js";
import { PeopleStore } from "./core/team/people.js";
import { type TeamRepoParts, teamRepo, teamServer } from "./core/team/serve.js";
import { CommentLimit } from "./core/team/writes.js";
import { takeOver } from "./core/service/take-over.js";
import { appAround, findOnPath, serviceEnv, SOCKET_ON_STDIN } from "./core/service/unit.js";
import { memoryDirFor, offerNotes, readMemoryNotes } from "./core/memory-notes.js";
import { KnowledgeService } from "./core/service.js";
import { sessionContextAt } from "./core/session-context.js";
import { changedSourceLines, pinLine, pinResolver, readSources, sourcesClient, staleSourceEntries } from "./core/sources.js";
import { listChanged, listDrafts, listStale, withSourceStates } from "./core/stale.js";
import { logToStderr, printable, printableJson } from "./core/printable.js";
import { type PinPlan, sourcesOf, VerifyError, verifyPages } from "./core/verify-pages.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./core/version.js";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { parse as parseYaml } from "yaml";
// Pro loads lazily through `pro()` below; the CLI knows it only by core's contract.
import { isUserError } from "./core/errors.js";
import { type CommandContext, HOST_API, type ProCommands } from "./core/host.js";
import type { PageType } from "./core/schema.js";

const program = new Command()
  .name("docsworth")
  .description("Agent-ready knowledge: team-owned pages, review SLAs, a citation gate for agents.")
  .version(PACKAGE_VERSION)
  .option("--as-of <date>", "evaluate SLAs as of YYYY-MM-DD instead of today", (v) => {
    if (!parseDate(v)) throw new InvalidArgumentError("expected YYYY-MM-DD");
    return v;
  });

/** "Now" for every SLA computation; --as-of pins it for reproducible reports. */
export function now(): Date {
  const asOf = program.opts<{ asOf?: string }>().asOf;
  return asOf ? parseDate(asOf)! : new Date();
}

// Records are judged by the same clock as everything else: one dated after `--as-of` doesn't count.
const repoAt = (dir: string | undefined) => {
  const root = resolve(dir ?? ".");
  return loadRepo(root, loadConfig(root), { now: now() });
};

/**
 * The change happened but its outcome isn't in a required log: say so, and exit 3 (done,
 * audit degraded) so automation can tell it from success (0) and failure (2).
 */
export const EXIT_AUDIT_DEGRADED = 3;
function auditDegraded(err: unknown, what: string): void {
  console.error(`docsworth: ${(err as Error).message} (${what}; exit ${EXIT_AUDIT_DEGRADED}: the audit outcome wasn't recorded)`);
  process.exitCode = EXIT_AUDIT_DEGRADED;
}

/** Who ran a local CLI command, for audit events that have no GitHub identity. */
const cliActor = () => ({ login: userInfo().username, mode: "local" as const, teams: [] as string[] });


/**
 * Docsworth pro is its own package (LICENSE.md in it), installed beside this one: globally
 * next to the global CLI, or in the same project. The CLI finds it by name, like any
 * dependency, and knows it only by core's contract (src/core/host.ts).
 */
const PRO_PACKAGE = "@docsworth-pro/pro";

/** True when pro isn't installed at all. A file missing *inside* an installed pro is a real error. */
function isMissingPro(err: unknown): boolean {
  if ((err as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") return false;
  try {
    import.meta.resolve(`${PRO_PACKAGE}/package.json`);
    return false; // pro is there, so what's missing is inside it
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND";
  }
}

/** "Pro isn't installed." Only pro() throws it; it prints like any ConfigError. */
class ProMissing extends ConfigError {}
/** Pro is installed but can't be used (`why`): it doesn't load, or it was built for another CLI. */
class ProUnusable extends ConfigError {
  constructor(
    feature: string,
    readonly why: string,
  ) {
    super(`${feature} needs Docsworth pro, which is installed but can't be used: ${why}`);
  }
}

/**
 * True when pro couldn't find this CLI by its package name, which pro imports the facade by.
 * That's the setup, not a fault inside pro: the two aren't installed side by side, as in
 * Docsworth's own repository, where the CLI is the root package and nothing installs it
 * under its name.
 */
function cantFindCli(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && (err as Error).message.startsWith(`Cannot find package '${PACKAGE_NAME}' `);
}

/**
 * Whether pro can be used, decided once: missing, unusable (why), or ok. Pro declares the
 * version of core's contract it was built for (src/core/host.ts, HOST_API); one built for
 * another is refused here, by name, rather than failing somewhere inside a command.
 */
let proState: Promise<{ missing: true } | { unusable: string } | { ok: true }> | undefined;
const proStatus = () =>
  (proState ??= (import(`${PRO_PACKAGE}/host-api`) as Promise<{ PRO_HOST_API: unknown }>).then(
    ({ PRO_HOST_API }): { unusable: string } | { ok: true } =>
      PRO_HOST_API === HOST_API ? { ok: true } : { unusable: `it was built for host API ${String(PRO_HOST_API)}, and this CLI has ${HOST_API}; install versions that match` },
    (err): { missing: true } | { unusable: string } => (isMissingPro(err) ? { missing: true } : { unusable: `it doesn't load: ${(err as Error).message}` }),
  ));

/**
 * Pro is a separate package, so the core CLI runs without it and a pro command says what's
 * missing. Once pro is known to be usable, a failure loading a module of it is pro's own: a
 * file missing inside it is a real error, reported as it is. The one exception is pro not
 * finding this CLI by name (cantFindCli), said in one line with what to do.
 */
async function pro<T>(feature: string, load: () => Promise<T>): Promise<T> {
  const state = await proStatus();
  if ("missing" in state) throw new ProMissing(`${feature} is part of Docsworth pro, which isn't installed`);
  if ("unusable" in state) throw new ProUnusable(feature, state.unusable);
  return load().catch((err: unknown) => {
    if (!cantFindCli(err)) throw err;
    throw new ProUnusable(feature, `it can't find ${PACKAGE_NAME}, the CLI it runs in. Install the two side by side; in Docsworth's own repository, run the CLI as \`npm run docsworth\``);
  });
}

/** Pro's commands (src/core/host.ts, ProCommands), once pro is known to be usable. */
const proCommands = (feature: string): Promise<ProCommands> =>
  pro(feature, async () => ((await import(`${PRO_PACKAGE}/commands`)) as { commands: ProCommands }).commands);

/** The pro commands a person runs, as the CLI names them, for the web app's settings. */
const PRO_COMMANDS = ["digest", "coverage --html", "compile", "audit", "access-review", "usage-report", "mirror", "promote", "bench"];

/**
 * What `serve` tells the web app pro adds: its commands when pro loads, none when it isn't
 * installed. The server doesn't need pro, so one that's installed but can't be used is named
 * on stderr, once, and the server runs without it.
 */
async function proForServe(): Promise<string[]> {
  try {
    await proCommands("serve");
    return PRO_COMMANDS;
  } catch (err) {
    if (err instanceof ProMissing) return [];
    const why = err instanceof ProUnusable ? err.why : `it doesn't load: ${(err as Error).message}`;
    process.stderr.write(`docsworth: Docsworth pro is installed but can't be used, so the web app shows it as not installed: ${printable(why)}\n`);
    return [];
  }
}

/**
 * Without pro, an audit_http block can't be fully validated, so only the plainly optional
 * shape counts as optional: an object naming its `url_env`, with `required` absent or false.
 * Anything else (required, malformed `required`, a non-object, no `url_env`) is treated as
 * required, which fails closed as httpSinkFromRepo does for a required or invalid block.
 */
function isOptionalSink(block: unknown): boolean {
  // A non-object has no url_env string, so the url_env test below already rejects it.
  const { url_env, required } = Object(block) as { url_env?: unknown; required?: unknown };
  return typeof url_env === "string" && url_env.length > 0 && (required === undefined || required === false);
}

/**
 * The pro HTTP audit sink, if `audit_http` is configured. Without pro the sink can't be set
 * up, which is handled as httpSinkFromRepo handles any sink that can't start: fatal when
 * required, otherwise a warning and no sink.
 */
async function httpSink(root: string) {
  const file = join(root, CONFIG_PATH);
  const raw = existsSync(file) ? (parseYaml(readFileSync(file, "utf8"), { schema: "core" }) as Record<string, unknown> | null) : null;
  const block = raw?.audit_http;
  if (block === undefined || block === null) return null;
  let commands: ProCommands;
  try {
    commands = await proCommands("audit_http");
  } catch (err) {
    if (!(err instanceof ProMissing) || !isOptionalSink(block)) throw err;
    process.stderr.write(`docsworth: audit collector disabled for this run: ${err.message}\n`);
    return null;
  }
  return commands.httpSinkFromRepo(root);
}

/** The audit log for this repo: the core file sink plus the pro HTTP sink, if configured. */
async function openAuditLog(root: string, config: Config): Promise<AuditLog | null> {
  const http = await httpSink(root);
  return createAuditLog(root, config, http ? [http] : [], { now });
}

/** What pro's commands get from this CLI (src/core/host.ts, CommandContext). */
const ctx: CommandContext = { now, repoAt, cliActor, openAuditLog, auditDegraded, requireEnv };

program
  .command("init")
  .description("scaffold a knowledge repo here: config, CODEOWNERS, root map and a writing guide (never overwrites)")
  .argument("[dir]", "repo root", ".")
  .option("--org <org>", "GitHub org owning the teams (default: from the origin remote)")
  .option("--team <team>", "team that owns the knowledge root to start with", "docs")
  .option("--repo <owner/name>", "GitHub repo; enables GitHub ACLs and PR tools (default: from the origin remote)")
  .option("--local", "do not set github.repo even if a GitHub remote exists; with no remote and no --org, the org is the label `local`")
  .option("--knowledge-root <dir>", "the folder of pages, such as an existing docs/ (default: knowledge)")
  .option("--ci", "also add .github/workflows/knowledge.yml")
  .action(async (dir: string, opts: { org?: string; team: string; repo?: string; local?: boolean; knowledgeRoot?: string; ci?: boolean }) => {
    const root = resolve(dir);
    const remote = githubRemote(root);
    // In local mode a folder with no remote needs no org: it gets a label, as a team is one.
    const org = opts.org ?? remote?.owner ?? (opts.local ? LOCAL_ORG : undefined);
    if (!org) throw new ConfigError(missingOrgMessage(root));
    const repo = opts.local ? undefined : (opts.repo ?? (remote ? `${remote.owner}/${remote.name}` : undefined));
    // GitHub mode needs teams, so an organization: asked before anything is written, of the
    // GitHub that holds the repo, when init can tell which.
    const apiUrl = repo ? githubApiFor(root, { fromRemote: remote !== null }) : null;
    const found = apiUrl ? resolveTokenFrom(process.env, root) : null;
    // Only whose token it is: checkGithubOrg says so when GitHub can't be reached.
    if (found && apiUrl)
      await checkTokenAccount(found, () => new GitHubClient(found.token, { baseUrl: apiUrl, timeoutMs: 10_000 })).catch((err: unknown) => {
        if (err instanceof IdentityError) throw err;
      });
    const checked = !repo
      ? []
      : apiUrl
        ? await checkGithubOrg(org, { token: found?.token ?? null, apiUrl })
        : [`couldn't tell which GitHub holds ${org}, so init didn't ask whether it's an organization; GitHub mode needs one, since a user account has no teams (on GitHub Enterprise, set DOCSWORTH_GITHUB_API_URL)`];
    const r = initRepo(root, { org, team: opts.team, repo, ci: opts.ci, knowledgeRoot: opts.knowledgeRoot, now: now() });
    for (const f of r.created) console.log(`created  ${f}`);
    for (const f of r.skipped) console.log(`exists   ${f}`);
    for (const h of [...checked, ...r.hints]) console.log(printable(`hint     ${h}`));
    const at = dir === "." ? "." : dir;
    console.log(`\nNext: ${r.firstRun && r.existingPages > 0 ? `docsworth adopt ${at}, then ` : ""}docsworth lint ${at}, then install the Claude Code plugin (see README).`);
    // Local mode: verifying in the web app needs the page's team among the person's teams, which
    // only their own local.yaml gives. Without it, their first edit there made a draft they
    // couldn't verify back, with nothing saying what to write where.
    const lines = repo ? null : localTeamLines(root, opts.team);
    if (lines) {
      console.log(
        `\n${printable(`To verify its pages in the web app, you need to be on ${opts.team.toLowerCase()} here. In local mode your teams come from your own local.yaml, never from the folder: add this to ${lines.file} (if it lists repos already, add the entry to them), or verify from a terminal with \`docsworth verify\`.`)}\n`,
      );
      for (const line of lines.yaml.trimEnd().split("\n")) console.log(printable(line));
    }
  });

program
  .command("lint")
  .description("validate frontmatter, CODEOWNERS ownership and links, and in GitHub mode ask GitHub about CODEOWNERS teams; exits 1 on errors")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--offline", "in GitHub mode, don't ask GitHub whether each CODEOWNERS team exists and can write")
  .option("--json", "machine-readable output")
  .action(async (dir: string, opts: { offline?: boolean; json?: boolean }) => {
    const repo = repoAt(dir);
    let result = lintRepo(repo, now());
    if (repo.config.github.repo && !opts.offline) {
      const api = teamsApi(repo.config);
      let found: ResolvedToken | null = null;
      let noToken: string | undefined;
      try {
        found = "url" in api ? resolveTokenFrom(process.env, repo.root) : null;
      } catch (err) {
        if (!(err instanceof IdentityError)) throw err;
        noToken = err.message; // a pinned account gh doesn't hold: unchecked, and why
      }
      let github: GitHubClient | null = null;
      try {
        // A short timeout: lint shouldn't wait half a minute on a network that isn't there.
        github = found && "url" in api ? new GitHubClient(found.token, { baseUrl: api.url, timeoutMs: 10_000 }) : null;
      } catch (err) {
        throw new ConfigError((err as Error).message); // an API URL a token may not go to
      }
      // Another account's token isn't the pinned one's: unchecked, and why.
      const client = github;
      if (client)
        await checkTokenAccount(found, () => client).catch((err: unknown) => {
          github = null;
          noToken = (err as Error).message;
        });
      result = withDiagnostics(result, await lintTeams(repo, github, "why" in api ? api.why : noToken));
    }
    console.log(opts.json ? printableJson(result) : formatDiagnostics(result));
    process.exitCode = result.errors > 0 ? 1 : 0;
  });

/**
 * A command's change to the folder's pages. In local mode it runs as serve's writes do: holding the
 * folder's lock, so it never interleaves with a save, and, outside git, between snapshots of the
 * folder's history, so edits by hand before it are recorded as outside and the change as the
 * person's. In GitHub mode no server writes the folder, so it runs as it is.
 */
async function folderChange<T>(root: string, verb: "adopt" | "verify", change: () => T): Promise<T> {
  // The command's own checks of the folder first: one it refuses is refused before anything in it
  // is locked or snapshotted.
  const { config } = repoPaths(root, verb === "adopt" ? AdoptError : VerifyError, verb);
  if (config.github.repo) return change();
  const author = (() => {
    try {
      return localIdentity(root).login ?? "the local person";
    } catch (err) {
      // A local.yaml that doesn't read names no one; the change goes ahead, as it did before.
      if (err instanceof LocalFileError) return "the local person";
      throw err;
    }
  })();
  let out: { value: T } | undefined;
  await folderWrite(root, config, author, async () => {
    out = { value: change() };
  });
  return out!.value;
}

program
  .command("adopt")
  .description("give existing markdown pages the frontmatter Docsworth needs, as drafts, and turn route links into .md links (working tree only)")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--team <team>", "owning team for pages CODEOWNERS gives no single team")
  .option("--review-every <period>", "review period for pages without one", "90d")
  .option(
    "--dates-from <repo>",
    "a git repo the pages were copied from: date each page by the newest commit there with its exact content, and name its file there in `sources` (repeatable)",
    (repo: string, repos: string[]) => [...repos, repo],
    [] as string[],
  )
  .option("--no-sources", "with --dates-from: don't name each copied page's file in `sources`")
  .option("--dry-run", "report what would change; write nothing")
  .option("--json", "machine-readable output")
  .action(async (dir: string, opts: { team?: string; reviewEvery: string; datesFrom: string[]; sources: boolean; dryRun?: boolean; json?: boolean }) => {
    const adopt = () => adoptRepo(resolve(dir), { now: now(), team: opts.team, reviewEvery: opts.reviewEvery, datesFrom: opts.datesFrom.map((repo) => resolve(repo)), sources: opts.sources, dryRun: opts.dryRun });
    const r = opts.dryRun ? adopt() : await folderChange(resolve(dir), "adopt", adopt);
    if (opts.json) return console.log(printableJson(r));
    // Paths, links, keys and reasons quote what pages hold: printed escaped.
    const say = (line: string) => console.log(printable(line));
    for (const l of r.left) say(`left       ${l.path}: ${l.reason}`);
    for (const l of r.linksLeft) say(`link left  ${l.path}: \`${l.link}\` ${l.why}`);
    if (r.extraFields.length) say(`config     frontmatter.extra_fields gains ${r.extraFields.join(", ")}`);
    for (const h of r.hints) say(`hint       ${h}`);
    const n = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
    for (const d of r.datedFrom ?? []) say(`dated      ${n(d.pages, "page")} from ${d.repo}`);
    for (const path of r.datedToday ?? []) say(`today      ${path}: no commit here or in --dates-from has this content`);
    for (const f of r.sourcesFrom ?? []) {
      if (f.github) say(`pinned     ${n(f.pinned, "page")} to ${f.github} at ${f.branch} (from ${f.repo})`);
      else say(`not pinned ${f.repo}: ${f.why} (${n(f.matched, "page")} copied from it)`);
    }
    for (const u of r.unpinned ?? []) say(`unpinned   ${u.path}: ${u.reason}`);
    console.log(
      `\n${r.dryRun ? "Would adopt" : "Adopted"} ${n(r.adopted.length, "page")} (${r.unchanged.length} unchanged, ${r.left.length} left); ` +
        `${r.linksRewritten} ${r.linksRewritten === 1 ? "link" : "links"} rewritten, ${r.linksLeft.length} left.`,
    );
    console.log(
      r.dryRun
        ? "Dry run: nothing written."
        : !inWorkTree(dir)
          ? `Nothing to commit: the folder isn't in git. Run \`docsworth lint ${dir}\`: adopted pages are drafts, cited once their team runs \`docsworth verify\`.`
          : `Nothing is committed. Review the diff, run \`docsworth lint ${dir}\`, and ${localOnlyRepo(dir) ? "commit it" : "open a pull request"}: adopted pages are drafts, cited once their team runs \`docsworth verify\`.`,
    );
  });

program
  .command("verify")
  .description("verify pages: each draft or canonical page under the paths becomes canonical, verified today, its sources pinned to their repos' current commits (working tree only)")
  .argument("<paths...>", "pages, or directories of them")
  .option("--dir <dir>", "knowledge repo root", ".")
  .option("--dry-run", "report what would change; write nothing")
  .option("--json", "machine-readable output")
  .action(async (paths: string[], opts: { dir: string; dryRun?: boolean; json?: boolean }) => {
    // Paths are the shell's, relative to where it runs, whatever --dir says.
    const root = resolve(opts.dir);
    const abs = paths.map((p) => resolve(p));
    // Each source moves to its repo's head where that's a regular file. Sources never stop a
    // page being verified: one that can't be read keeps its pin, and says why.
    const named = sourcesOf(root, abs);
    const pins = new Map<string, PinPlan>();
    if (named.length) {
      const config = loadConfig(root);
      const client = await sourcesClient(config, process.env, root);
      // One resolver for the run: pages naming the same file share its reads and one budget.
      const resolve = "gh" in client ? pinResolver(client.gh, { knowledgeRepo: config.github.repo }) : null;
      for (const n of named) {
        if (!resolve) pins.set(n.path, { pins: [], left: n.sources.map((s) => ({ repo: s.repo, path: s.path, from: s.commit, reason: `not read: ${"why" in client ? client.why : ""}` })) });
        else {
          const r = await resolve(n.sources);
          pins.set(n.path, { pins: r.pins, left: r.left.map(({ confirmed: _, ...l }) => l) });
        }
      }
    }
    const verify = () => verifyPages(root, abs, { now: now(), dryRun: opts.dryRun, pins });
    const r = opts.dryRun ? verify() : await folderChange(root, "verify", verify);
    if (opts.json) return console.log(printableJson(r));
    for (const l of r.left) console.log(printable(`left  ${l.path}: ${l.reason}`));
    // Local mode: a change agents weren't cited from until now, accepted here without being shown.
    for (const a of r.accepted ?? []) console.log(printable(`accepted ${a.path}: a change made since ${a.since}, verified unseen`));
    for (const c of r.cleaned ?? []) console.log(printable(`removed ${c}'s leftover verified copy`));
    for (const m of r.sources?.moved ?? []) console.log(printable(pinLine(m)));
    for (const l of r.sources?.left ?? []) console.log(printable(`left pin ${l.repo}/${l.path} (${l.page}): ${l.reason}`));
    // Once the pin moves, stale no longer reports the change: say it once more where it can't be missed.
    const past = (r.sources?.moved ?? []).filter((m) => m.change?.state === "changed").length;
    if (past)
      console.log(
        past === 1
          ? "\n1 pin moved past a changed file: check its page against the change before you commit."
          : `\n${past} pins moved past a changed file: check each page against its change before you commit.`,
      );
    console.log(`\n${r.dryRun ? "Would verify" : "Verified"} ${r.verified.length} page${r.verified.length === 1 ? "" : "s"} (${r.unchanged.length} already verified today, ${r.left.length} left).`);
    if (r.dryRun) return console.log("Dry run: nothing written.");
    console.log(
      !inWorkTree(root)
        ? "Nothing to commit: the folder isn't in git, so the change is in its files now."
        : localOnlyRepo(root)
          ? "Nothing is committed: this repository has no remote, so review the diff and commit it."
          : "Nothing is committed: open a pull request, which the owning team reviews.",
    );
  });

program
  .command("unlock")
  .description("remove the lock a Docsworth write left in a folder when its process stopped part-way (local mode)")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--force", "also remove a lock held from another computer, or one that can't be read")
  .addHelpText("after", "\nA write holds .knowledge/write.lock while it changes the folder. A process killed mid-write leaves it, and writes then refuse until it's removed. Check the folder's pages first: the write may have stopped part-way. unlock refuses a lock whose process is still running.")
  .action((dir: string, opts: { force?: boolean }) => {
    console.log(unlock(resolve(dir), { force: opts.force, dir }));
  });

program
  .command("stale")
  .description("pages past their review SLA or without a team owner, then pages that changed, or whose sources did, since they were verified")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--owner-team <team>", "only this team's pages")
  .option("--no-sources", "don't ask GitHub whether the files pages name in `sources` changed")
  .addOption(new Option("--diff", "under each changed source, the lines that changed (with --json, as its `diff`)").conflicts("sources"))
  .option("--json", "machine-readable output")
  .addHelpText("after", "\nSources are read as GitHub has them now, whatever --as-of says. Reading them needs a token (GITHUB_TOKEN, GH_TOKEN or `gh auth login`).")
  .action(async (dir: string, opts: { ownerTeam?: string; json?: boolean; sources: boolean; diff?: boolean }) => {
    const repo = repoAt(dir);
    const stale = listStale(repo.pages, repo, now(), opts.ownerTeam);
    const edited = listChanged(repo.pages, repo, now(), opts.ownerTeam);
    // The pages stale reports on, as listStale picks them: not deprecated, and the team's if one is named.
    const live = repo.pages.filter((p) => p.status !== "deprecated" && (!opts.ownerTeam || p.owner_team === opts.ownerTeam));
    const { reports, notes } = opts.sources ? await readSources(repo, live, { texts: opts.diff }) : { reports: [], notes: [] };
    const changed = staleSourceEntries(reports, repo, now());
    if (opts.json) console.log(printableJson([...stale, ...edited, ...changed]));
    else {
      // A draft isn't verified yet: past its review date, it's old, not wrong. Listed apart.
      const drafts = stale.filter((s) => s.status === "draft" && s.reason === "overdue");
      const rest = stale.filter((s) => !drafts.includes(s));
      for (const s of rest) console.log(`${s.reason.padEnd(10)} ${s.id.padEnd(30)} @${s.owner_team.padEnd(10)} ${s.detail}`);
      console.log(`${rest.length} stale or unowned pages`);
      for (const s of drafts) console.log(`${"draft".padEnd(10)} ${s.id.padEnd(30)} @${s.owner_team.padEnd(10)} ${s.detail}`);
      if (drafts.length)
        console.log(
          drafts.length === 1
            ? "1 draft past its review date. A draft isn't verified yet, so that says it's old, not wrong: `docsworth drafts` is the verify queue."
            : `${drafts.length} drafts past their review date. A draft isn't verified yet, so that says they're old, not wrong: \`docsworth drafts\` is the verify queue.`,
        );
      for (const s of edited) console.log(`${s.reason.padEnd(10)} ${s.id.padEnd(30)} @${s.owner_team.padEnd(10)} ${s.detail}`);
      if (edited.length) console.log(`${edited.length} ${edited.length === 1 ? "page" : "pages"} changed since being verified: still citable, and verifying ${edited.length === 1 ? "it" : "one"} clears this`);
      for (const line of changedSourceLines(reports)) console.log(printable(line));
      if (reports.length) console.log(`${changed.length} ${changed.length === 1 ? "page" : "pages"} with a changed source`);
    }
    for (const line of notes) console.error(line);
    const untold = [...changedSinceVerified(repo, now()).untold].filter((p) => !opts.ownerTeam || p.owner_team === opts.ownerTeam).length;
    if (untold)
      console.error(
        `docsworth: couldn't tell whether ${untold} citable ${untold === 1 ? "page" : "pages"} changed since being verified: this folder must be the top of a full clone, up to date with the default branch, and git 2.31 or later (or the page had another audience then)`,
      );
  });

program
  .command("freshness")
  .description(
    "how long since each page changed, and which pages name a file that's gone, from git alone: no init, no config, any repository's docs folder. Read-only; in a partial clone it needs git 2.44.1, 2.45.1, or 2.46 or later, which fetch nothing",
  )
  .argument("[dir]", "a folder of pages in a git repository", ".")
  .option("--older-than <period>", "count a page unchanged for longer than this: 365d, 26w, 6m, 1y", "365d")
  .option("--json", "machine-readable output")
  .action((dir: string, opts: { olderThan: string; json?: boolean }) => {
    const run = freshness(dir, { now: now(), olderThan: opts.olderThan });
    console.log(opts.json ? printableJson(run.report) : formatFreshness(run, adoptionLines(run, process.cwd())));
  });

program
  .command("drafts")
  .description("the verify queue: draft pages, newest content first (a draft with invalid frontmatter is a lint error, not listed: run lint first)")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--owner-team <team>", "only this team's pages")
  .option("--no-sources", "don't ask GitHub whether the files drafts name in `sources` changed")
  .option("--json", "machine-readable output")
  .addHelpText("after", "\nA draft whose source changed since it was copied is marked `re-sync`: copy it again before verifying it. Reading sources needs a token, as for `stale`.")
  .action(async (dir: string, opts: { ownerTeam?: string; json?: boolean; sources: boolean }) => {
    const repo = repoAt(dir);
    const drafts = listDrafts(repo.pages, repo, now(), opts.ownerTeam);
    // The drafts' sources, read as `stale` reads them; not read, the queue is as it was.
    const byPath = new Map(repo.pages.map((p) => [p.path, p]));
    const { reports, notes } = opts.sources ? await readSources(repo, drafts.map((d) => byPath.get(d.path)!), { what: "draft" }) : { reports: [], notes: [] };
    const queue = reports.length ? withSourceStates(drafts, reports) : drafts;
    if (opts.json) console.log(printableJson(queue));
    else {
      const resync = (d: (typeof queue)[number]) => ("source" in d && d.source === "changed" ? "re-sync" : "");
      // Column widths, once: a reduce, not a spread, so a long queue can't overflow the call stack.
      const widest = (f: (d: (typeof queue)[number]) => string) => queue.reduce((w, d) => Math.max(w, f(d).length), 0);
      const [states, marks, owners, paths] = [widest((d) => d.sla_state), widest(resync), widest((d) => `@${d.owner_team}`), widest((d) => d.path)];
      // Titles and paths quote what pages hold: printed escaped. The re-sync column only when one is.
      for (const d of queue)
        console.log(printable(`${d.changed}  ${d.sla_state.padEnd(states)}  ${marks ? `${resync(d).padEnd(marks)}  ` : ""}${`@${d.owner_team}`.padEnd(owners)}  ${d.path.padEnd(paths)}  ${d.title}`));
      const n = `${queue.length} ${queue.length === 1 ? "draft" : "drafts"}`;
      console.log(queue.length ? `\n${n}. A team verifies a page once it has read it: docsworth verify <path>` : `${n}.`);
      const changed = queue.filter((d) => resync(d));
      if (changed.length) {
        console.log(
          changed.length === 1
            ? "1 draft's source changed since it was copied: re-sync it from its source, then verify it."
            : `${changed.length} drafts' sources changed since they were copied: re-sync each from its source, then verify it.`,
        );
        // The reports are the drafts' only: each change, as `stale` prints it.
        for (const line of changedSourceLines(reports)) console.log(printable(line));
      }
    }
    for (const line of notes) console.error(line);
  });

program
  .command("coverage")
  .description("ownership coverage: % of pages team-owned and % verified within SLA, by team")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--json", "machine-readable output")
  .option("--html <file>", "also write a static dashboard")
  .action(async (dir: string, opts: { json?: boolean; html?: string }) => {
    const repo = repoAt(dir);
    const c = computeCoverage(repo, now());
    console.log(opts.json ? JSON.stringify(c, null, 2) : formatCoverage(c));
    if (opts.html) await (await proCommands("coverage --html")).coverageHtml(ctx, c, repo, opts.html);
  });

program
  .command("digest")
  .description("weekly owner digest per team: overdue, due, changed since verified, source changed, most read by agents; prints unless --send")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--team <team>", "only this team")
  .option("--send", "post to Slack (webhook from digest.slack_webhook_env / team_webhooks)")
  .option("--no-sources", "don't ask GitHub whether the files pages name in `sources` changed: the digest says they weren't checked")
  .option("--json", "machine-readable output")
  .addHelpText("after", "\nReading sources needs a token, as for `stale`; without one the digest says they weren't checked.")
  .action(async (dir: string, opts: { team?: string; send?: boolean; json?: boolean; sources: boolean }) => (await proCommands("digest")).digest(ctx, dir, opts));

program
  .command("compile")
  .description("compile canonical runbooks into SKILL.md files")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--out <dir>", "output directory (default: skills.out_dir from config)")
  .option("--check", "exit 1 if compiled skills drifted from their source pages")
  .option("--mark-stale", "with --check: mark drifted skills stale in place")
  .option("--dry-run", "report what would compile without writing")
  .option("--include-restricted", "also compile runbooks whose acl is not internal")
  .action(async (dir: string, opts: { out?: string; check?: boolean; markStale?: boolean; dryRun?: boolean; includeRestricted?: boolean }) => (await proCommands("compile")).compile(ctx, dir, opts));

program
  .command("mcp")
  .description("serve the knowledge repo to agents over MCP (stdio)")
  .argument("[dir]", "knowledge repo root (default: DOCSWORTH_KNOWLEDGE_DIR, else the current directory)")
  .addHelpText("after", "\nIn local mode (no github.repo), you are the local person: your name and teams come from $XDG_CONFIG_HOME/docsworth/local.yaml (else ~/.config/docsworth/local.yaml), never from the folder. Writes change the folder at once, and a canonical page a write changes becomes a draft until someone on its team verifies it. Agents can't verify there: a person does, in the web app or with `docsworth verify`.")
  .action(async (dir: string | undefined) => {
    // The plugin launcher passes the repo in the environment: on Windows its command line
    // goes through cmd.exe, which would split a path at a space.
    const root = resolve(dir ?? (process.env.DOCSWORTH_KNOWLEDGE_DIR || "."));
    const config = loadConfig(root);
    const identity = IdentityProvider.fromEnv(config, process.env, {}, root);
    // Fail closed: in GitHub mode, prove the caller's identity before serving anything.
    const who = await identity.fresh();
    const audit = await openAuditLog(root, config);
    // A required audit log that can't record the start refuses to serve at all.
    await audit?.emit({ kind: "server_start", actor: actorOf(who), detail: { config_sha256: configHash(root), mode: who.mode, policy: policySummary(config.policy) } });
    // What changed outside Docsworth since the last session, as a version of the folder's hidden
    // history, if it keeps one (local mode outside git). It never holds up the start.
    void snapshotIfKept(root, config);
    // From here on, stdin's end, SIGINT and SIGTERM, in any order, share one stop, which
    // records server_stop once. The MCP SDK's client ends stdin, waits 2 s, then sends
    // SIGTERM (and SIGKILL 2 s later), and a client may signal without ending stdin at all.
    let stopping: Promise<void> | undefined;
    const stop = () =>
      (stopping ??= (async () => {
        // The fs watcher keeps the event loop alive; closing it lets the process end.
        service.close();
        // A history snapshot still running finishes first: its git would outlive the process.
        await settled(root);
        // The same details as server_start, for the config in force at the end. A stop that a
        // required log can't take is said on stderr, and the process exits 1, however it was
        // stopped, rather than lose it silently.
        await audit
          ?.emit({ kind: "server_stop", actor: actorOf(who), snapshot: service.snapshot(), detail: { config_sha256: configHash(root), mode: who.mode, policy: policySummary(service.policy()) } })
          .catch((err: unknown) => {
            process.stderr.write(`docsworth: couldn't record server_stop: ${(err as Error).message}\n`);
            process.exitCode = 1;
          });
        await audit?.flush();
      })());
    // The client went away: stop, and let in-flight responses drain; the process then exits
    // on its own.
    process.stdin.once("end", () => void stop());
    // A signal asks for the process to end, so it exits, but only once the stop is recorded:
    // with 0, as `serve` does (or 1, above). A signal is the ordinary way a client stops its
    // server, and the stop was orderly, as on stdin's end; 128 + n would report a kill that
    // didn't happen. Once a signal has been read, a repeat of it finds no handler and kills at
    // once, if the stop hangs; while the process is blocked (the load, the snapshot's git),
    // signals wait for it, and only SIGKILL ends it. These go in before the repo loads below: a
    // signal during a long load is then held until the load ends (`service` is set by then,
    // since nothing here yields before connect()), instead of killing the process with
    // server_start recorded and no stop.
    for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => void stop().then(() => process.exit()));
    const service = new KnowledgeService(root, identity, now);
    service.pageLink = (id) => pageLinkAt(root, id);
    service.watch();
    const stdio = new StdioServerTransport();
    const transport = audit ? auditTransport(stdio, audit, () => identity.get(), {
            includeQueries: config.audit_log.include_queries,
            initialActor: actorOf(who),
            known: () => service.knownValues(),
            snapshot: () => service.snapshot(),
          }) : stdio;
    await createMcpServer(service, { who, whoami: () => identity.get() }).connect(transport);
    process.stderr.write(`docsworth: serving ${root} (${who.mode}${who.login ? ` as ${who.login}` : ""}) over stdio\n`);
  });

program
  .command("session-context")
  .description("what the Claude Code plugin tells each new session: the pages a reader on no team sees, counted, and when to search them first")
  .argument("[dir]", "knowledge repo root (default: DOCSWORTH_KNOWLEDGE_DIR, else the current directory)")
  .option("--hook", "print it as a SessionStart hook's JSON, and print nothing when there's nothing to say or anything fails")
  .action((dir: string | undefined, opts: { hook?: boolean }) => {
    const root = resolve(dir ?? (process.env.DOCSWORTH_KNOWLEDGE_DIR || "."));
    if (!opts.hook) {
      const r = sessionContextAt(root, now());
      if ("text" in r) console.log(r.text);
      else console.error(`docsworth: nothing to say: ${printable(r.silent)}`);
      return;
    }
    // A hook that fails would show the person an error as their session starts: it says
    // nothing instead, and the server says what's wrong when it's called.
    try {
      const r = sessionContextAt(root, now());
      if ("text" in r) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.text } })}\n`);
    } catch {
      // nothing to add
    }
  });

program
  .command("memory-notes")
  .description("Claude Code's memory notes worth a page: a project's project and reference notes, each with the draft_page arguments it suggests (writes nothing)")
  .argument("[project]", "the project whose notes to read (default: the current directory)")
  .option("--memory-dir <dir>", "read the notes in this directory instead of the project's")
  .option("--json", "print the report as JSON, for the plugin's memory-to-pages skill")
  .action((project: string | undefined, opts: { memoryDir?: string; json?: boolean }) => {
    const dir = resolve(opts.memoryDir ?? memoryDirFor(project ?? "."));
    if (!existsSync(dir)) throw new ConfigError(`no memory notes at ${dir}; name the directory with --memory-dir`);
    const report = offerNotes(dir, readMemoryNotes(dir));
    if (opts.json) {
      console.log(printableJson(report));
      return;
    }
    console.log(`${printable(dir)}: ${report.offered.length} to offer as draft pages, ${report.held.length} held back, ${report.skipped.length} of other types`);
    for (const n of report.offered) console.log(`  offer  ${printable(n.file)} (${n.type}${n.modified ? `, ${n.modified.slice(0, 10)}` : ""}): ${printable(n.draft.title)}`);
    for (const n of report.held) console.log(`  held   ${printable(n.file)} (${n.type}): ${n.why}`);
  });

program
  .command("serve")
  .description("serve the knowledge repo to the Docsworth web app and browser extension (MCP over HTTP, on 127.0.0.1 only)")
  .addHelpText("after", "\nIn local mode (no github.repo), you are the local person: your name and teams come from $XDG_CONFIG_HOME/docsworth/local.yaml (else ~/.config/docsworth/local.yaml), never from the folder. Writes change the folder at once, and a canonical page a write changes becomes a draft until someone on its team verifies it.")
  .argument("[dir]", "knowledge repo root (default: DOCSWORTH_KNOWLEDGE_DIR, else the current directory)")
  .option("--port <n>", "port on 127.0.0.1", (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new InvalidArgumentError("expected a port number");
    return n;
  }, DEFAULT_PORT)
  .option("--allow-extension <id>", "let this browser extension (its 32-letter id) call the server; repeatable", (v: string, prev: string[]) => {
    if (!EXTENSION_ID.test(v)) throw new InvalidArgumentError("expected an extension id: 32 letters a to p");
    return [...prev, v];
  }, [] as string[])
  .option("--rotate-token", "replace the access token first (pair the extension again afterwards)")
  .option("--print-token", "print the access token, for pairing the extension, and exit")
  .option("--no-open", "don't open the web app in your browser (on macOS, run in a terminal, serve opens it connected)")
  .action(async (dir: string | undefined, opts: { port: number; allowExtension: string[]; rotateToken?: boolean; printToken?: boolean; open: boolean }) => {
    const root = resolve(dir ?? (process.env.DOCSWORTH_KNOWLEDGE_DIR || "."));
    const config = loadConfig(root);
    // In this user's state directory, outside the repo: it can't be committed.
    const tokenDir = stateDir(root);
    if (opts.printToken) {
      console.log(loadToken(tokenDir, { rotate: opts.rotateToken }));
      return;
    }
    const identity = IdentityProvider.fromEnv(config, process.env, {}, root);
    // Fail closed, as `mcp` does: in GitHub mode, prove the identity before listening.
    const who = await identity.fresh();
    const audit = await openAuditLog(root, config);
    await audit?.emit({ kind: "server_start", actor: actorOf(who), detail: { config_sha256: configHash(root), mode: who.mode, policy: policySummary(config.policy), transport: "http" } });
    const token = loadToken(tokenDir, { rotate: opts.rotateToken });
    // The built web app sits next to the built CLI (dist/web); from source there is none.
    const web = join(dirname(fileURLToPath(import.meta.url)), "web");
    const webRoot = existsSync(join(web, "index.html")) ? web : null;
    const serving = await startServer({
      root,
      identity,
      who,
      audit,
      includeQueries: config.audit_log.include_queries,
      now,
      port: opts.port,
      token,
      extensions: new Set(opts.allowExtension),
      webRoot,
      proCommands: await proForServe(),
      // The extension pairs through a native dialog, on macOS; elsewhere it pastes the link.
      pairing: { ask: pairingAsk(process.platform), label: sanitizeLabel(config.github.repo ?? config.github.org) },
      log: logToStderr,
    }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") throw new ConfigError(`port ${opts.port} is in use (by the Docsworth service, if it's installed: \`docsworth open\` opens it); pick another with --port`);
      throw err;
    });
    // The URL carries the token in its fragment, which the browser never sends to a server.
    process.stderr.write(`docsworth: serving ${root} (${who.mode}${who.login ? ` as ${who.login}` : ""}) at ${serving.url}\n`);
    let opener: { kill(): void } | null = null;
    const stop = async () => {
      opener?.kill();
      await serving.close();
      await audit
        ?.emit({ kind: "server_stop", actor: actorOf(who), detail: { config_sha256: configHash(root), mode: who.mode, policy: policySummary(config.policy), transport: "http" } })
        .catch((err: unknown) => process.stderr.write(`docsworth: couldn't record server_stop: ${(err as Error).message}\n`));
      await audit?.flush();
      process.exit(0);
    };
    for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => void stop());
    // After the handlers, so Ctrl-C always stops cleanly; not awaited, so a slow browser holds nothing up.
    opener = maybeOpen({
      open: opts.open,
      isTTY: process.stderr.isTTY === true,
      platform: process.platform,
      hasApp: webRoot !== null,
      env: process.env,
      link: () => serving.connectLink(),
      log: logToStderr,
    });
  });

/** The built web app, next to the built CLI (dist/web); from source there is none. */
function webRootHere(): string | null {
  const web = join(dirname(fileURLToPath(import.meta.url)), "web");
  return existsSync(join(web, "index.html")) ? web : null;
}

const portOption = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new InvalidArgumentError("expected a port number");
  return n;
};

/** Each line the service logs, with the time: launchd's log file has none of its own. */
const serviceLog = (msg: string) => process.stderr.write(`${new Date().toISOString()} docsworth: ${printable(msg)}\n`);

/** Team mode: one count of each person's comments, over every repo this process serves. */
const commentLimit = new CommentLimit();

/**
 * Starts one of the service's repos as `serve <dir>` starts its one: config, identity proven
 * (fail closed), its sessions, server_start recorded. Identity is built from the service's
 * environment without a token or the pin variable (serviceEnv), and built again if GitHub
 * later rejects its token. In team mode that identity is the server's account, which also
 * proves it can read the org's teams; each person's sessions answer by their own identity.
 */
async function startServiceRepo(root: string, env: NodeJS.ProcessEnv, proCommands: readonly string[], team = false): Promise<Stoppable> {
  try {
    const config = loadConfig(root);
    const build = () => IdentityProvider.fromEnv(config, env, {}, root); // root: its own pin (git config docsworth.githubUser)
    // Team mode: a token gh gives later must still be the server's own account's.
    const identity = new RebuildingIdentity(build(), build, undefined, { sameAccount: team });
    const who = await identity.fresh();
    const audit = await openAuditLog(root, config);
    const detail = () => ({ config_sha256: configHash(root), mode: who.mode, policy: policySummary(config.policy), transport: "http" });
    let sessions: SessionTable | undefined;
    const parts: TeamRepoParts | null = team
      ? teamRepo({
          config,
          server: identity,
          who,
          stateDir: stateDir(root),
          loaded: () => {
            const l = sessions!.loader.current();
            return [l.repo, l.mirror];
          },
          comments: {
            limit: commentLimit,
            teams: () => {
              const { loader } = sessions!;
              const { repo } = loader.current();
              return loader.comments.audiences((id) => repo.byId.has(id), config.github.repo ?? null);
            },
          },
          log: serviceLog,
        })
      : null;
    sessions = new SessionTable({
      root,
      identity,
      who,
      audit,
      includeQueries: config.audit_log.include_queries,
      now,
      proCommands,
      log: serviceLog,
      ...(parts ? { personIdentity: parts.personIdentity, teamWrites: parts.teamWrites, pin: parts.pin } : {}),
    });
    try {
      await parts?.prove();
    } catch (err) {
      await sessions.close();
      throw err;
    }
    await audit?.emit({ kind: "server_start", actor: actorOf(who), detail: detail() });
    return {
      sessions,
      who,
      audit,
      noCollector: config.audit_http != null && !proCommands.length,
      ...(parts ? { team: parts.team } : {}),
      async stop() {
        await sessions.close();
        await audit?.emit({ kind: "server_stop", actor: actorOf(who), detail: detail() }).catch((err: unknown) => serviceLog(`couldn't record server_stop for ${root}: ${(err as Error).message}`));
        await audit?.flush();
      },
    };
  } catch (err) {
    throw service.startHint(err, root, process.platform, appAround(realpathSync(fileURLToPath(import.meta.url))) !== null);
  }
}

/** This command's node, by the path on PATH when that's the same file (Homebrew's stays put across upgrades). */
function ownNode(): string {
  const onPath = findOnPath("node", process.env.PATH);
  try {
    if (onPath && realpathSync(onPath) === realpathSync(process.execPath)) return onPath;
  } catch {
    /* fall through */
  }
  return process.execPath;
}

function serviceDeps(): service.ServiceDeps {
  const env = process.env;
  const cli = realpathSync(fileURLToPath(import.meta.url));
  return {
    env,
    platform: process.platform,
    manager: () => managerFor(process.platform, env),
    self: { node: ownNode(), cli, built: cli.endsWith(".js"), app: appAround(cli) },
    token: (rotate) => loadToken(serviceStateDir(env), { rotate }),
    client: (port, token) => new ServiceClient(port, token),
    teamClient: (port, token, team) => new ServiceClient(port, token, 5000, { team }),
    wait: (port, token) => waitForServer(port, token, 30_000),
    open: (link) => openInBrowser(link).done,
    canOpen: process.platform === "darwin" && !env.SSH_CONNECTION && !env.SSH_TTY && env.BROWSER !== "none",
    systemGit: () => runSync("xcode-select", ["-p"]).status === 0,
    signedOut: (root, e) => {
      try {
        return resolveTokenFrom(e, root) ? null : "gh isn't signed in to GitHub: run `gh auth login`";
      } catch (err) {
        if (err instanceof IdentityError) return err.message; // the repo's pinned account, which gh doesn't hold
        throw err;
      }
    },
    cwd: process.cwd(),
    out: (line) => console.log(`docsworth: ${line}`),
  };
}

/** An answer for the Mac app: one line of JSON on stdout. */
function answered({ answer, code }: { answer: object; code: 0 | 1 }): void {
  console.log(JSON.stringify(answer));
  process.exitCode = code;
}

const serviceCmd = program
  .command("service")
  .description("the login service: one server for every registered knowledge repo, started at login (launchd on macOS, systemd on Linux)");

serviceCmd
  .command("install")
  .description("register these repos, install the service and start it; run again to apply a change")
  .argument("[dirs...]", "knowledge repos to register (they're kept in the registry)")
  .option("--port <n>", "port on 127.0.0.1 (kept in the registry; default 4747)", portOption)
  .option("--rotate-token", "replace the service's access token (tabs and the extension connect again)")
  .option("--no-open", "don't open the web app afterwards")
  .action(async (dirs: string[], opts: { port?: number; rotateToken?: boolean; open: boolean }) => {
    const d = serviceDeps();
    const open = opts.open && d.canOpen && process.stdout.isTTY === true && !process.env.CI;
    process.exitCode = await service.install(d, dirs, { port: opts.port, rotateToken: opts.rotateToken, open });
  });

serviceCmd
  .command("add")
  .description("register a knowledge repo, and restart the service if it's installed")
  .argument("<dir>", "the knowledge repo")
  .option("--name <name>", "its name in the app and in URLs (default: the directory's name)")
  .action(async (dir: string, opts: { name?: string }) => {
    process.exitCode = await service.add(serviceDeps(), dir, opts.name);
  });

serviceCmd
  .command("remove")
  .description("stop serving a repo (the repo itself is untouched), and restart the service if it's installed")
  .argument("<name-or-dir>", "its name, or its directory")
  .action(async (which: string) => {
    process.exitCode = await service.remove(serviceDeps(), which);
  });

serviceCmd
  .command("status")
  .description("whether the service is installed and running, and each repo's state (exit 1 when something needs attention)")
  .option("--json", "the same as one line of JSON, never the token")
  .action(async (opts: { json?: boolean }) => {
    if (opts.json) return answered(await answers.status(serviceDeps()));
    process.exitCode = await service.status(serviceDeps());
  });

serviceCmd
  .command("start")
  .description("start the installed service, as it is installed, if it isn't running")
  .action(async () => {
    process.exitCode = await service.start(serviceDeps());
  });

serviceCmd
  .command("prove")
  .description("for the Mac app: whether the server on the service's port is the service, and which process (exit 1 when it isn't)")
  .requiredOption("--json", "answer in JSON (the only form there is)")
  .option("--code", "with a single-use code that connects the web app")
  .action(async (opts: { code?: boolean }) => answered(await answers.prove(serviceDeps(), opts)));

serviceCmd
  .command("take-over")
  .description("for the Mac app: put this docsworth's service in place of an older one's, or the old one back if a repo it served no longer works")
  .action(async () => {
    process.exitCode = await takeOver(serviceDeps());
  });

serviceCmd
  .command("check")
  .description("for the Mac app: what a folder is, before it's registered; writes nothing (exit 1 when something is in the way)")
  .argument("<dir>", "the folder")
  .requiredOption("--json", "answer in JSON (the only form there is)")
  .action((dir: string) => answered(answers.check(serviceDeps(), dir)));

serviceCmd
  .command("restart")
  .description("start the service again, and on macOS have it hold the port again if it isn't")
  .action(async () => {
    process.exitCode = await service.restart(serviceDeps());
  });

serviceCmd
  .command("invite")
  .description("team mode: a link that connects one person's browser to this server once, as them, with what GitHub gives them")
  .argument("<login>", "their GitHub login")
  .option("--expires <duration>", "how long the link works: 30m, 24h or 7d at most (default: the registry's team.invite_hours, else 24h)")
  .action(async (login: string, opts: { expires?: string }) => {
    process.exitCode = await service.invite(serviceDeps(), login, opts);
  });

serviceCmd
  .command("people")
  .description("team mode: who is connected or invited, the repos GitHub gives them, and each client's token id")
  .action(async () => {
    process.exitCode = await service.people(serviceDeps());
  });

serviceCmd
  .command("revoke")
  .description("team mode: end a person's access (by login: every client, and their invite) or one client's (by token id, with what it connected)")
  .argument("<login-or-token-id>", "a GitHub login, or a token id from `docsworth service people`")
  .action(async (target: string) => {
    process.exitCode = await service.revoke(serviceDeps(), target);
  });

serviceCmd
  .command("uninstall")
  .description("stop the service and remove it from login (the registry and token are kept)")
  .action(async () => {
    process.exitCode = await service.uninstall(serviceDeps());
  });

serviceCmd
  .command("run")
  .description("run the service in the foreground: what launchd or systemd runs, and how to see why it fails")
  .option("--port <n>", "port on 127.0.0.1, instead of the registry's", portOption)
  .action(async (opts: { port?: number }) => {
    const reg = readRegistry();
    if (!reg.repos.length) throw new ConfigError("no repos are registered: `docsworth service add <dir>`");
    const token = loadToken(serviceStateDir());
    const env = serviceEnv(process.env);
    const proCommands = await proForServe();
    const team = reg.team;
    const hosts = reg.repos.map((r) => new ManagedRepo(r.name, { log: serviceLog, start: () => startServiceRepo(r.path, env, proCommands, Boolean(team)) }));
    const port = opts.port ?? reg.port;
    // Team mode: people connect by invite, each with a personal token; there's no one to ask Allow.
    const people = team ? new PeopleStore(serviceStateDir(), { idleDays: team.tokenIdleDays }) : null;
    const serving = await startServer({
      repos: hosts,
      port,
      socketOnStdin: process.env[SOCKET_ON_STDIN] === "1",
      token,
      extensions: new Set(),
      webRoot: webRootHere(),
      log: serviceLog,
      ...(team && people ? { team: teamServer({ config: team, people, hosts }) } : { pairing: { ask: pairingAsk(process.platform) } }),
    }).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") throw new ConfigError(`port ${port} is in use: another docsworth serve, or another program; \`docsworth service status\` says more`);
        throw err;
      },
    );
    serviceLog(`serving ${hosts.length} repo${hosts.length === 1 ? "" : "s"} at http://127.0.0.1:${serving.port}/${team ? `, for people at ${team.origin}` : ""}`);
    // One stop for SIGINT and SIGTERM both: a second signal waits for the first to record
    // each repo's server_stop, rather than exit under it.
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= serving.close().then(() => process.exit(0)));
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void stop());
  });

program
  .command("open")
  .description("open the web app in your browser, already connected to the login service")
  .argument("[repo]", "a registered repo's name or directory (default: the one you're in, else the list of repos)")
  .action(async (repo: string | undefined) => {
    process.exitCode = await service.open(serviceDeps(), repo);
  });

function configHash(root: string): string {
  return createHash("sha256").update(readFileSync(join(root, ".knowledge/config.yaml"))).digest("hex");
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new ConfigError(`${name} is not set (see .env.example)`);
  return v;
}

program
  .command("mirror")
  .description("read-only mirror of Confluence/Notion into .knowledge/mirror, scored for freshness and ownership")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--source <name>", "only the source with this name")
  .action(async (dir: string, opts: { source?: string }) => (await proCommands("mirror")).mirror(ctx, dir, opts));

program
  .command("mirror-purge")
  .description("delete the local mirror cache (all sources, or one); idempotent and audited")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--source <kind>", "only this source, as in mirror ids: confluence or notion")
  .action(async (dir: string, opts: { source?: string }) => (await proCommands("mirror-purge")).mirrorPurge(ctx, dir, opts));

program
  .command("promote")
  .description("open a PR copying a mirrored page into knowledge/ with frontmatter pre-filled")
  .argument("<mirror-id>", "e.g. mirror:confluence:ENG:12345")
  .argument("[dir]", "knowledge repo root", ".")
  .requiredOption("--owner-team <team>", "team that will own the page (must match CODEOWNERS for its path)")
  .option("--type <type>", "runbook | service | guide | policy", "runbook")
  .option("--id <id>", "page id (default: derived from the title)")
  .option("--dir <dir>", "directory under the knowledge root")
  .option("--dry-run", "print the page instead of opening a PR")
  .action(async (mirrorId: string, dir: string, opts: { ownerTeam: string; type: PageType; id?: string; dir?: string; dryRun?: boolean }) => (await proCommands("promote")).promote(ctx, mirrorId, dir, opts));

const bench = program.command("bench").description("citation-accuracy benchmark: diy vs ungated vs gated");

bench
  .command("run")
  .description("answer a question set with Claude under each configuration (spends API credits)")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--questions <file>", "questions YAML (default: <dir>/questions.yaml)")
  .option("--out <dir>", "results directory (default: bench-results/<date>)")
  .option("--systems <list>", "comma-separated subset of diy,ungated,gated (default: all)")
  .option("--model <model>", "Claude model", process.env.DOCSWORTH_BENCH_MODEL || "claude-opus-5-5")
  .option("--limit <n>", "only the first n questions", (v) => Number(v))
  .option("--concurrency <n>", "parallel runs", (v) => Number(v), 4)
  .option("--label <text>", "what this run is", "harness validation only")
  .action(async (dir: string, opts: { questions?: string; out?: string; systems?: string; model: string; limit?: number; concurrency: number; label: string }) => (await proCommands("bench")).benchRun(ctx, dir, opts));

bench
  .command("score")
  .description("owner-graded answer correctness from a filled-in grading.csv")
  .argument("<results-dir>")
  .action(async (dir: string) => (await proCommands("bench")).benchScore(ctx, dir));

program
  .command("audit")
  .description("audit report: ownership coverage, stale and overlapping pages, DIY accuracy score")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--bench <results-dir>", "include a bench run's metrics")
  .option("--out <dir>", "write audit.md and audit.html here", ".")
  .option("--title <text>", "report title", "Knowledge readiness audit")
  .action(async (dir: string, opts: { bench?: string; out: string; title: string }) => (await proCommands("audit")).audit(ctx, dir, opts));

program
  .command("access-review")
  .description("who can see, verify and approve what: per page, per team, and with --members per person")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--members", "list each team's members through GitHub (your token decides what you see)")
  .option("--format <md|csv>", "markdown report, or CSV of pages (or people, with --members)", "md")
  .option("--server-account <login>", "team mode: also check the account a team server opens PRs as (push, read:org, and whether it can bypass code-owner review)")
  .action(async (dir: string, opts: { members?: boolean; format: string; serverAccount?: string }) => (await proCommands("access-review")).accessReview(ctx, dir, opts));

program
  .command("usage-report")
  .description("what agents asked for, from the audit log: by tool and team, outcomes, top and excluded pages")
  .argument("[dir]", "knowledge repo root", ".")
  .option("--since <period>", "how far back, e.g. 7d, 4w, 3m", "30d")
  .option("--audit-dir <dir>", "read audit files from here instead of the configured directory")
  .action(async (dir: string, opts: { since: string; auditDir?: string }) => (await proCommands("usage-report")).usageReport(ctx, dir, opts));

export { program };

const isMain = process.argv[1] && /(?:cli\.(?:ts|js)|docsworth)$/.test(process.argv[1]);
if (isMain) {
  program.parseAsync().catch(async (err: unknown) => {
    if (isUserError(err)) {
      // A message can quote a path or a value a page holds: printed escaped.
      console.error(`docsworth: ${printable((err as Error).message)}`);
      // Exit 3 if the failure also left a change its required audit log doesn't show.
      process.exit(process.exitCode === EXIT_AUDIT_DEGRADED ? EXIT_AUDIT_DEGRADED : 2);
    }
    throw err;
  });
}
