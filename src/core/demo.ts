import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { CONFIG_PATH } from "./config.js";
import { formatDate, utcToday } from "./duration.js";
import { UserError } from "./errors.js";
import { gitBytesAt } from "./git.js";
import { LOCAL_STATE_GITIGNORE } from "./init.js";

// `docsworth demo`: an example wiki to look at, with no GitHub and nothing to set up. It's the repository's own example
// (examples/acme, in the package), as it would stand today, and nothing about it is staged: a git repository whose runbook names a
// script, which a later commit changed. What the web app says of it is what local mode says of any folder (clone-source.ts).
// Its data is the README's pictures' too (packages/web/scripts/readme-shots.ts).

const EXAMPLE = fileURLToPath(new URL("../../examples/acme", import.meta.url));
/** The day the example's dates are written for. They're pinned to it there, and moved here. */
const EXAMPLE_DAY = Date.parse("2026-11-02");
const DAY_MS = 86_400_000;

/** The day `ago` days before `now`. */
export const daysBefore = (now: Date, ago: number): string => formatDate(new Date(utcToday(now).getTime() - ago * DAY_MS));

/** One of the example's pages with its verified date as long before `now` as it is before the day it's written for. */
export const asOfToday = (text: string, now: Date): string =>
  text.replace(/^last_verified: (\S+)$/m, (_, day: string) => `last_verified: ${daysBefore(now, Math.round((EXAMPLE_DAY - Date.parse(day)) / DAY_MS))}`);

/** `text` with its one `old` replaced: the example and what's added to it here change apart, and this says so. */
export function replaceOnce(text: string, old: string, now: string): string {
  if (text.split(old).length !== 2) throw new Error(`expected one ${JSON.stringify(old)} in the example`);
  return text.replace(old, () => now);
}

// ---- What's added to the example.

/** What the deploy runbook follows, which never changed since. */
export const ROLLOUT = "strategy:\n  canary:\n    steps:\n      - setWeight: 5\n      - setWeight: 25\n      - setWeight: 100\n";
/** What the rollback runbook follows, as it was when that was verified, and now. */
export const ROLLBACK = `#!/usr/bin/env bash
# Return a service to an earlier version. Skips the canary.
set -euo pipefail
service="$1"; sha="$2"

shipyard rollback "$service" --env prod --to "$sha"
shipyard status "$service" --wait
`;
export const ROLLBACK_NOW = ROLLBACK.replace("shipyard rollback", '# Jobs kept writing to the new schema during the last rollback.\nshipyard jobs pause "$service"\nshipyard rollback').replace(
  "--wait\n",
  '--wait\nshipyard jobs resume "$service"\n',
);
export const DIAGRAM = "```mermaid\nflowchart LR\n  A[Merge to main] --> B[Staging, 30 min]\n  B --> C[Canary 5%]\n  C --> D[25%]\n  D --> E[100%]\n  C -. errors .-> F[Abort]\n  D -. errors .-> F\n```\n\n";

const INCIDENTS: [id: string, title: string, severity: string, state: string, ago: number, services: string, what: string][] = [
  ["webhook-delays", "Webhooks delayed 40 minutes", "sev2", "open", 2, "payments", "Merchants got webhooks up to 40 minutes late after the dispatcher lost its queue."],
  ["ledger-recon", "Ledger reconciliation mismatch", "sev2", "fixing", 5, "ledger, payments", "The nightly reconciliation found 112 settlements with no journal line."],
  ["checkout-latency", "Checkout latency above 2 s", "sev3", "fixing", 10, "checkout", "p99 latency on checkout rose after a cache flush at peak."],
  ["eu-card-declines", "EU card payments declined", "sev1", "closed", 17, "payments", "EU cards were declined for 18 minutes when the fallback provider's certificate expired."],
  ["bad-deploy", "Bad deploy reached 100%", "sev2", "closed", 24, "checkout, payments", "A deploy passed its canary and failed at full traffic. It was rolled back in 9 minutes."],
  ["cdn-stale-assets", "Old assets served after release", "sev3", "closed", 33, "web", "The CDN kept the previous release's scripts for an hour."],
];
/** The incidents' folder, as the config describes it: a table, or a board. */
export const COLLECTION = `collections:
  - folder: incidents
    fields:
      severity: { type: select, options: [sev1, sev2, sev3] }
      state: { type: select, options: [open, fixing, closed] }
      started: { type: date }
      services: { type: list }
    sort: -started
    group: state
`;
/** The incidents' pages by path, each with how many days ago it was verified. */
export function incidentPages(now: Date): [path: string, text: string, ago: number][] {
  return INCIDENTS.map(([id, title, severity, state, started, services, what]) => {
    const ago = started - 1; // the day after it started
    const fields = `fields:\n  severity: ${severity}\n  state: ${state}\n  started: ${daysBefore(now, started)}\n  services: [${services}]\n`;
    const head = `title: ${title}\nid: inc-${id}\ntype: guide\nstatus: canonical\nowner_team: sre\nlast_verified: ${daysBefore(now, ago)}\nreview_every: 180d\ndescription: ${what}\n${fields}`;
    return [`knowledge/incidents/${id}.md`, `---\n${head}---\n# ${title}\n\n${what}\n`, ago];
  });
}
/** CODEOWNERS with the incidents' line, before the last. */
export const withIncidents = (codeowners: string): string => replaceOnce(codeowners, "/knowledge/security/", "/knowledge/incidents/           @acme/sre\n/knowledge/security/");

const [DEPLOY, ROLL_BACK] = ["knowledge/runbooks/deploy-production.md", "knowledge/runbooks/rollback-deploy.md"];
/** `page`, one of those two runbooks, naming the file it follows at `commit`. */
export const following = (page: string, file: { repo: string; path: string; commit: string }): string =>
  replaceOnce(page, "\ndescription:", `\nsource_of_truth: code\nsources:\n  - repo: ${file.repo}\n    path: ${file.path}\n    commit: ${file.commit}\ndescription:`);

// ---- The repository.

/** What it's called: a name `sources` can hold, which needs an owner. Nothing ever asks GitHub about it, and no page links there. */
const REPO = "acme/engineering";
const CONFIG = `format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\nsla:\n  due_soon_days: 14\n${COLLECTION}`;
/** Whose commits a team's pages come in by. */
const PEOPLE: Record<string, string> = { platform: "Priya", sre: "Sam", payments: "Mei", security: "Noor", devex: "Jonas" };
/** The teams of whoever looks: all but security, so that what someone isn't shown can be seen too. */
const TEAMS = ["platform", "sre", "payments", "devex"];

interface Commit {
  ago: number;
  who: string;
  subject: string;
  files: Record<string, string>;
}

export interface Demo {
  /** The wiki: a git repository. */
  root: string;
  /** The title of the page to look at first. */
  first: string;
  /** What this process's environment must say, so that it's this folder's person who looks, and what it keeps goes in `dir`. */
  env: Record<string, string>;
}

/** Makes the demo in `dir`, an empty folder, which then holds all there is of it. */
export function makeDemo(dir: string, now: Date): Demo {
  const [root, config, state] = ["acme", "config", "state"].map((name) => join(dir, name)) as [string, string, string];
  // None of the person's own git config, as it's made and as it's served: no hook, filter, signature, template or address of theirs.
  const apart = { XDG_CONFIG_HOME: config, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "no-gitconfig") };
  const git = (args: string[], input?: string) => {
    const r = gitBytesAt(root, args, { ...apart, HOME: dir }, input === undefined ? undefined : Buffer.from(input));
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new UserError("the demo is a git repository, and there's no git here: install it, then run this again");
    if (r.signal) throw new UserError(`the demo wasn't made: git ${args[0]} was stopped (${r.signal})`); // a terminal's Ctrl-C is git's too
    if (r.status !== 0) throw new UserError(`couldn't make the demo: git ${args[0]} said: ${r.stderr.toString("utf8").trim() || r.error?.message}`);
    return r.stdout.toString("utf8").trim();
  };
  mkdirSync(root, { recursive: true });
  git(["init", "-q", "--template=", "-b", "main"]);

  const example = (path: string) => readFileSync(join(EXAMPLE, path), "utf8");
  const pages = new Map(
    readdirSync(join(EXAMPLE, "knowledge"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".md"))
      .map((f) => `knowledge/${f.split(sep).join("/")}`)
      .sort()
      .map((path) => [path, asOfToday(example(path), now)]),
  );
  pages.set(DEPLOY, replaceOnce(pages.get(DEPLOY)!, "## When to use", `${DIAGRAM}## When to use`));
  const agoOf = (text: string) => Math.round((utcToday(now).getTime() - Date.parse(field(text, "last_verified"))) / DAY_MS);

  const began = 1 + Math.max(...[...pages.values()].map(agoOf));
  const beside = { [CONFIG_PATH]: CONFIG, ".knowledge/.gitignore": LOCAL_STATE_GITIGNORE, CODEOWNERS: withIncidents(example("CODEOWNERS")), "deploy/rollout.yaml": ROLLOUT, "deploy/rollback.sh": ROLLBACK };
  git(["fast-import", "--quiet"], history([{ ago: began, who: PEOPLE.platform!, subject: "Start the wiki", files: beside }], now));
  // What the two runbooks were checked against: both files were still as this commit has them.
  const commit = git(["rev-parse", "main"]);
  // Each page comes in on the day it was verified, so that its history says what the page does.
  const verified = [...pages].map(([path, text]): Commit => {
    const file = { [DEPLOY]: "deploy/rollout.yaml", [ROLL_BACK]: "deploy/rollback.sh" }[path];
    return { ago: agoOf(text), who: PEOPLE[field(text, "owner_team")]!, subject: `Verify: ${field(text, "title")}`, files: { [path]: file ? following(text, { repo: REPO, path: file, commit }) : text } };
  });
  const incidents = incidentPages(now).map(([path, text, ago]): Commit => ({ ago, who: PEOPLE.sre!, subject: `Write up: ${field(text, "title")}`, files: { [path]: text } }));
  const change = { ago: 4, who: PEOPLE.platform!, subject: "Pause a service's jobs while it's rolled back", files: { "deploy/rollback.sh": ROLLBACK_NOW } };
  git(["fast-import", "--quiet"], history([...verified, ...incidents, change], now, commit));
  git(["reset", "-q", "--hard"]);
  git(["remote", "add", "origin", `https://github.com/${REPO}.git`]);

  mkdirSync(join(config, "docsworth"), { recursive: true });
  writeFileSync(join(config, "docsworth", "local.yaml"), stringify({ repos: [{ path: root, teams: TEAMS }] }));
  return { root, first: field(pages.get(ROLL_BACK)!, "title"), env: { ...apart, XDG_STATE_HOME: state, DOCSWORTH_NO_GH_CLI: "1" } };
}

const field = (page: string, name: string): string => new RegExp(`^${name}: (.+)$`, "m").exec(page)![1]!;

/** `commits`, the oldest first, as `git fast-import` reads them onto main, after `from`. */
function history(commits: Commit[], now: Date, from?: string): string {
  return [...commits]
    .sort((a, b) => b.ago - a.ago)
    .map(({ ago, who, subject, files }, i) => {
      const by = `${who} <${who.toLowerCase()}@acme.example> ${Date.parse(`${daysBefore(now, ago)}T15:00:00Z`) / 1000} +0000`;
      const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
      const changed = Object.entries(files).map(([path, text]) => `M ${text.startsWith("#!") ? "100755" : "100644"} inline ${path}\n${data(text)}`);
      return `commit refs/heads/main\nauthor ${by}\ncommitter ${by}\n${data(subject)}${i === 0 && from ? `from ${from}\n` : ""}${changed.join("")}\n`;
    })
    .join("");
}
