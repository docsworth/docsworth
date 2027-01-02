<img src="docs/logo.png" width="96" height="96" alt="">

# Docsworth

[![docsworth/docsworth MCP server](https://glama.ai/mcp/servers/docsworth/docsworth/badges/score.svg)](https://glama.ai/mcp/servers/docsworth/docsworth)

**A lightweight wiki for your team and its coding agents. It says when a page may be wrong.**

Docsworth keeps runbooks, decisions and service docs as markdown in a git repo of your own. People read and edit them in
a web app. Claude Code and other agents read the same pages through an MCP server. Every page has exactly one owning
team, a review date and, if you name them, the files it describes: when one of those changes, the page says so.

**See it in a minute,** on an example wiki, with no GitHub and nothing to set up: `npx @docsworth/cli@latest demo`

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/docsworth/docsworth/main/docs/images/page-dark.webp">
  <img alt="A runbook in the web app, with its diagram, its owner, the day it was verified and the file it was checked against" src="docs/images/page-light.webp">
</picture>

*The web app on example data. This page was checked against `deploy/rollout.yaml`, in another repo, which hasn't
changed since.*

### Pages are checked against what they describe

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/docsworth/docsworth/main/docs/images/source-dark.webp">
  <img alt="The rollback runbook, marked as changed since, with the lines that changed in the script it follows" src="docs/images/source-light.webp">
</picture>

This runbook follows a script in another repo. Three lines were added to the script after the runbook was verified, so
the page says "changed since" and shows them. An agent that reads the page is told too. It's a warning, not a verdict: the
page can still be cited, and its team decides whether it's still right. Files in other repos are checked where your
pages are on GitHub. See [Sources](docs/format-spec.md#sources).

### Agents read it natively, and cite only what's verified

![Claude Code in the checkout service's repo, answering from another team's runbooks](docs/demo.gif)

*Claude Code with the Docsworth plugin, in the repo of a service called checkout. Asked how to roll back a deploy, it
answers from platform's runbooks and cites them. Asked how to scale up the cluster, it finds platform's runbook past its
review date, so it won't give the steps, and names platform as the team to ask. A real session on the
[example](examples/acme) pages, with only the idle time cut.*

A page that's a draft, or past its review date, comes back from `search` and `read` without its text, with the reason and
its team (*past review date, owned by platform*), unless an agent asks for it to update the page. So the agent names the
team to ask, rather than following steps that may have gone stale.

### People write in it like any wiki

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/docsworth/docsworth/main/docs/images/editor-dark.webp">
  <img alt="Editing a runbook: markdown with an insert menu on the left, a live preview on the right" src="docs/images/editor-light.webp">
</picture>

Type `/` for a table, a warning or a diagram, and see the page as you write. Saving opens a pull request for the team
that owns it. Describe the fields a folder's pages have, such as an incident's severity and state, and the folder opens as
a table or a board. See [Collections](docs/format-spec.md#collections).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/docsworth/docsworth/main/docs/images/board-dark.webp">
  <img alt="A folder of incidents as a board, grouped into open, fixing and closed" src="docs/images/board-light.webp">
</picture>

### What you get

- **Customer-owned git.** Plain markdown in your GitHub repo; no lock-in, and it reviews
  like code.
- **Enforced ownership.** `docsworth lint` fails CI unless each page's CODEOWNERS rule names
  exactly one team, and that team matches the page.
- **Citation gate.** Only `canonical` pages inside their SLA are citable. The gate is
  fixed and not configurable.
- **Nothing writes the default branch.** Agents propose edits through pull requests. Owners verify a page in
  one action: a record on its own branch, no PR.
- **Comments for people.** Discuss a page, or words you select in it, in the web app: reply, resolve,
  edit, delete. Name someone with `@`, and see what's new for you on the overview. They're kept in your
  repo, on a branch of their own, and never sent to agents.
- **"This step didn't work."** Say so from the page in the web app, in one line, on the step itself. An agent that finds a
  page wrong, and doesn't know the fix, can report it too. Until someone resolves it, the page says so above its text, `read` tells
  every agent that a problem is reported, and `docsworth stale` tells the team.
- **Polish without drift.** Agents can restructure and reword a page as a `polish`
  PR. The server refuses one that changes a code block, inline code, a link, a number
  or a negation word, or that puts numbered steps in another order where it can match them. The check reads pages as CommonMark does, and is fuzzed against
  CommonMark's reference parser: no miss in 1.5 million mutated pages.
- **Mirror, don't migrate.** Read-only Confluence and Notion mirror, scored for
  freshness, ownership and overlap with canonical pages. With `mirror.serve`, agents
  see it as context they may never cite.
- **Skills compiler.** Verified runbooks compile into `SKILL.md` files that agents
  execute.
- **Agents read free.** No metering on reads.

Setting it up for a team? [We'll help, free](#using-it-with-a-team).

**How stale are your docs?** In any git repository's docs folder, with no setup:

```bash
npx @docsworth/cli@latest freshness
```

It counts the pages whose text no commit has changed in over a year, by folder, and the pages past a review date in their frontmatter. It also lists the pages that name a file in the repository that's gone since they were written, with when it went. It only reads.

## 5-minute quickstart

You need Node 22.12+, a GitHub repo for your knowledge, and Claude Code.

Install the CLI from npm. It's `@docsworth/cli`: `agent-kb` and `docsworth` there are
not ours.

```bash
npm install --global @docsworth/cli
```

```bash
cd your-knowledge-repo
docsworth init --team platform     # config, CODEOWNERS, root map, a guide
docsworth lint .                   # 3 pages, 0 errors, once GitHub has the team (below)
```

`init` reads your GitHub org and repo from the repo's remote, an SSH alias for github.com
included; in a repo without one yet, add `--org <your-org>`. Add `--ci` for a workflow that
lints every PR and every push to the default branch, and one that lists the pages a PR's change affects.

**Just trying it?** Look around an example wiki first, with no GitHub and nothing to set up:

```bash
npx @docsworth/cli@latest demo
```

It opens the web app on a copy of its own, and removes the copy when you stop it (Ctrl-C). Open "Roll back a deploy" from the
overview: the script it describes changed after the page was verified, so the page says so and shows the lines. It needs git.

To start a wiki of your own, any folder will do, with no GitHub at all: `docsworth init --local --team
platform` there, then `docsworth lint .`.

- **GitHub mode needs an organization.** Pages are owned by teams, and only a GitHub
  organization has teams. For a repo under your own account, `init` stops and says so: add
  `--local`, and a team is a label Docsworth keeps itself, with no GitHub permissions behind
  it.
- **The team must exist, and be able to write to the repo,** or GitHub ignores it in
  CODEOWNERS. In GitHub mode, `lint` asks GitHub, so until you've given `platform` write
  access it fails on `team-missing` or `team-no-write`. Without a token that can read the
  org's teams, it warns instead (`--offline` skips the check).
- **Docs you already have,** an MkDocs or Docusaurus site's `docs/` say: see
  [Adopting existing docs](#adopting-existing-docs).

Install the Claude Code plugin from this repo's marketplace:

```bash
claude plugin marketplace add docsworth/docsworth
```

```bash
claude plugin install docsworth@docsworth
```

The plugin runs the published CLI through `npx`. To run your own install instead (Docsworth
pro needs it), set `DOCSWORTH_BIN` in Claude Code's environment to its absolute path, such
as `$(npm prefix -g)/bin/docsworth`.

Start Claude Code in the knowledge repo, or set `DOCSWORTH_KNOWLEDGE_DIR` to its path, then ask
*"How do I add a page to our knowledge base?"*. The answer cites
`guide-writing-pages`.

The server uses your own GitHub identity (`GITHUB_TOKEN`, `GH_TOKEN` or `gh auth
token`), so your repo and team permissions decide what you see.

If `gh` is signed in to more than one account, it gives the token of whichever is active, and
another tool can switch that. To fix the account for a knowledge repo, run this in it:

```bash
git config docsworth.githubUser <your-login>
```

Docsworth then asks `gh` for that account's token, and refuses a token in `GITHUB_TOKEN` or
`GH_TOKEN` that's another account's. `--global` sets it for every repo, and
`DOCSWORTH_GITHUB_USER` overrides both.

**Codex, or another MCP client.** The server is plain stdio:

```bash
codex mcp add docsworth -- npx -y @docsworth/cli mcp /path/to/your-knowledge-repo
```

Codex starts MCP servers with a minimal environment, so a `GITHUB_TOKEN` exported in your
shell doesn't reach Docsworth. If you've run `gh auth login`, there's nothing to do.
Otherwise add `env_vars = ["GITHUB_TOKEN"]` under `[mcp_servers.docsworth]` in
`~/.codex/config.toml`.

**A hook in another agent.** The plugin tells Claude when it changes a file that a page describes. Another agent whose hooks
can run a command on its edits, and give it what the command prints, can be told the same. Have the hook run this with the file's path:

```bash
docsworth describes --brief path/to/file /path/to/your-knowledge-repo
```

It prints one sentence, or nothing, and exits 0. It doesn't remember what it has said: the hook should ask once for a file.

## A knowledge repo per project

The quickstart installs the plugin for every project you open. If each project has its own
knowledge repo, install the plugin in each project instead, at local scope:

```bash
cd ~/src/api
claude plugin install docsworth@docsworth --scope local
```

Then point it at that project's knowledge repo in `.claude/settings.local.json`, the
project's settings that are yours alone and not committed:

```json
{
  "env": {
    "DOCSWORTH_KNOWLEDGE_DIR": "~/src/api-knowledge",
    "DOCSWORTH_BIN": "/usr/local/bin/docsworth"
  }
}
```

- **`~` works in `DOCSWORTH_KNOWLEDGE_DIR`,** which the plugin reads as a shell would.
- **`DOCSWORTH_BIN` is an absolute path,** and optional: without it, the plugin runs the
  published CLI. The plugin runs it as written, so `~`, `$(npm prefix -g)` and a bare
  `docsworth` that Claude Code's `PATH` may not reach don't work. `echo "$(npm prefix
  -g)/bin/docsworth"` prints the path to paste.
- **A default for every other project:** set `DOCSWORTH_KNOWLEDGE_DIR` in
  `~/.claude/settings.json` as well.
- **A tool that starts Claude itself** (a script, a CI job, one Claude session starting
  another) sets `DOCSWORTH_KNOWLEDGE_DIR` for each run:
  `DOCSWORTH_KNOWLEDGE_DIR=~/src/api-knowledge claude -p "…"`. A value Claude inherits from
  its environment beats the settings at every scope, so without it a run in one project
  serves the knowledge repo its parent had.

## Adopting existing docs

Docs you already have, an MkDocs or Docusaurus site's say, become pages without moving a
URL. Name their folder when you run `init`:

```bash
docsworth init --knowledge-root docs --team docs   # config and CODEOWNERS; no pages of its own
docsworth adopt                                     # the frontmatter each page lacks, as drafts
docsworth lint .
```

If the repo's root holds an `mkdocs.yml` (its `docs_dir`) or a `docusaurus.config.*` (its
`docs/`) with pages in that folder, `init` without `--knowledge-root` stops before writing
anything, and asks: the site's folder, or `--knowledge-root knowledge` to start a new one
beside it. A site elsewhere in the repo isn't looked for: name its folder yourself.

`adopt` gives each page the fields it lacks, and keeps everything it has:

- a page's `id` is its own, else its file name, a Docusaurus number prefix removed, so the
  site's URLs stay where they are;
- on an MkDocs site, and in a repo with no docs site, no URL comes from an id, so `adopt`
  makes one where the file name can't be it. A directory's `index.md` or `README.md` takes its directory's (`index` at the top).
  A name that's no id is made one (`GOOGLE_CHAT.md` is `google-chat`), and pages with the same
  name take their folders' names too, as few as it takes: `login/plan.md` is `login-plan`.
  `adopt` shows the first few of these, and `--dry-run --json` lists them all. Agents cite a
  page by its id, so change one you don't like before you commit it;
- its `type` comes from the closest folder whose name says one (`runbooks`, `adr`, `services`,
  `policies`), the knowledge root's own name included, else `guide`;
- its owner comes from CODEOWNERS, else `--team`;
- a route link like `/guides/setup` becomes a relative link to the file,
  `../guides/setup.md`;
- keys a site generator keeps, such as `sidebar_position`, go in `frontmatter.extra_fields`;
- images a site serves from its `static/` directory (`/img/x.png`) get a hint naming the
  `static_dirs` line to add, after which lint reads them there.

A page or link it can't settle stays as it is, listed, and lint fails it until it's fixed
by hand: on a Docusaurus site, a category index like `guides/index.md` (an id would move its
URL) and two pages with one file name; anywhere, two pages nothing tells apart
(`Net_Work.md` beside `net work.md`) and a link to nothing. `--dry-run` reports and writes
nothing.

`adopt` takes a repo for a Docusaurus site's by the site's config, a `_category_.json`, a
page's `slug` or `sidebar_` key, or a page named after its folder (`guides/guides.md`). If the
site is in another repo and nothing here says so, check the ids it made: there, an id is part
of a page's URL.

**Pages copied in from other repos.** A page's date (`last_verified`) is when its content
last changed: its last commit here, else today. A file copied in from elsewhere has no
history here. So, before changing the copies in any way, name the repos they came from:

```bash
docsworth adopt --team docs --dates-from ~/src/api --dates-from ~/src/web
```

- **How a page is dated.** It gets the newest commit, in those repos' history, that
  introduced its exact content, whatever the file is called there. Failing that, it gets
  the newest commit here with that content. Failing both, today, and adopt lists it.
- **What adopt reports:** how many pages each repo dated.
- **Each copied page names its file there** in `sources`, so `docsworth stale` says once that
  file changes: the repo as its remote's URL names it on GitHub, the file's path, and the newest
  commit on its remote's default branch (`refs/remotes/<remote>/HEAD`, as last fetched) that gave
  the file the page's content.
  A page whose content is in several files, or isn't on that branch, gets none, and adopt says
  why. `--no-sources` writes none.
- **What won't match:** a copy edited before adopt ran, content behind a git filter other
  than line endings (Git LFS, say), and content that appeared only in a merge's conflict
  resolution.
- **Moves count.** A file moved or renamed there without edits counts as changed when it
  moved.

Adopted pages are drafts, so agents cite none of them yet. `docsworth drafts` is the queue,
newest content first: a page changed last week is likelier to be right than one untouched
for a year. A draft whose source changed since it was copied is marked `re-sync`: copy it
again before verifying it. Once a team has read its pages:

```bash
docsworth drafts                   # what to read and verify, newest first
docsworth verify knowledge/guides  # canonical, verified today
```

Both commands only change files. Commit them and open a pull request, which CODEOWNERS
sends to the owning team. In a repository with no remote, both say to commit instead.

**A page can name the file it describes,** a runbook its script say, and `docsworth stale` then says when that file changes.
Written by hand, it needs no commit id:

```yaml
sources:
  - repo: acme/ledger                # owner/name, for a file beside the page too
    path: scripts/drain_queue.sh
```

`docsworth lint` wants a commit there, and `docsworth verify` writes it: the newest on that repository's default branch. For a
file in the page's own repository that takes no GitHub token: it's the default branch as your clone last fetched it.
A `path` can be a folder too, such as `services/ledger` (no `/` at its end): it changed when anything in it did.

If the site stays up, set `site_url` (`https://docs.example.com/docs/`) in the config.
Then a link to a page someone can't see reads `[restricted page]` by its full URL on the
site, as it already does by its route. A link without an extension that names nothing
reads `[restricted page]` too: a route can't be told from a hidden page's.

## Moving from Notion

`import` turns a Notion export into draft pages. In Notion, export a page or the workspace as
**Markdown & CSV**, with subpages, and unzip it outside your knowledge folder:

```bash
docsworth import ~/Downloads/Export --dry-run   # what would come in, and what wouldn't
docsworth import ~/Downloads/Export             # drafts under knowledge/notion/
docsworth lint .
```

- **Pages** keep Notion's nesting, and links between them become relative `.md` links.
- **Images and PDFs** go beside the page that shows them, photos without their metadata (which can say
  where they were taken). Other files, those over 5 MiB, and a photo that needs its metadata to be shown
  the right way up are left out and listed.
- **A database** becomes a folder you can see as a table or a board: its columns are its pages' fields, declared in the
  config's `collections`. A column of links or files, or of long text, stays as a list under each page's title.
  Where the table says something its pages don't, or its rows have pages of their own, it stays a table on its page,
  and `import` says why. Have everyone on 0.10.1 first, as an older Docsworth refuses a config with `collections`:
  `--no-tables` keeps every table on its page. `Tags` and `Labels` become the page's labels (`applies_to`) too.
- **Callouts** become quotes.
- **What it lists:** files it left out, links that lead nowhere, and pages that still link to Notion.

**Notion's permissions aren't in an export.** Everyone who can read the knowledge repo can read
what you import, and where it takes guests, so can they. Leave out what they shouldn't see, or give one team a section of its own:
`docsworth import ~/Downloads/HR --into hr --acl people --team people`.

**Most of a workspace isn't knowledge.** Trackers and to-do lists export as a page per row. Pick the
sections worth keeping, by a page's name or the end of its path, and leave out what's in them that isn't:

```bash
docsworth import ~/Downloads/Export --only "Team/Eng Wiki" --only "Product Wiki" --skip Tasks --skip Archive
```

A link to a page you didn't pick goes to it in Notion.

**Look for passwords before you commit.** Setup pages often hold them, and git keeps what you commit for good. `import` lists each
line of the pages it brings in that looks like it holds a password, a key or a token, by its file and number and never the value. The page comes in all the same. It can't
tell them all, and reads no image or PDF, so look yourself too. `--dry-run` lists them first.

You can import a workspace section by section. Each page keeps its Notion id (`notion_id`), so a later
import skips the pages already in and links to them. `import` changes no page that's there, and only
changes files: review them, then commit and open a pull request. As with `adopt`, agents cite none until
its team verifies it.

## Moving from Confluence

`import` reads a Confluence Cloud space through its API, with an API token, and writes its pages as drafts:

```bash
export CONFLUENCE_BASE_URL=https://acme.atlassian.net
export CONFLUENCE_EMAIL=you@example.com
export CONFLUENCE_API_TOKEN=…                    # id.atlassian.com → Security → API tokens
docsworth import confluence:ENG --dry-run        # what would come in, and what wouldn't
docsworth import confluence:ENG                  # drafts under knowledge/confluence/
```

`ENG` is the space's key, the part after `/spaces/` in a page's address. The token is read from the environment
only, and sent only to that site. Nothing in Confluence is changed.

- **Pages** keep their place in the page tree, and their labels (`applies_to`). Links between them become relative `.md` links, to
  the heading where the link named one. A link to any other page still goes to Confluence, by the page's number, and is listed.
- **Images and PDFs** go beside the page that shows them, by the same rules as Notion's.
- **Boxes, expands, tables, code, tasks, statuses, mentions and emoji** become what the web app shows. A macro with no text of its
  own, such as a gallery, leaves a note on the page saying it isn't imported, and the report counts each.
- **Restricted pages are left out,** and everything under them, and listed. So is a page whose restrictions can't be read. Where a link to
  one has no words of its author's, it says "a page in Confluence". So does one to a page of another space, which fewer people may be able to open.
- **Also left out, and listed:** archived pages, live docs, folders with no page in them, whiteboards, databases and blog posts.
  Comments and history stay in Confluence.

**Everyone who can read the knowledge repo can read what you import,** and every guest where it takes them, even where fewer people could open the space. Look
at the pages before you share them, for passwords too: `import` lists the lines that look like they hold one, as for Notion. `--only`, `--skip`, `--into`, `--team` and `--acl` work as they do for
Notion: `docsworth import confluence:HR --only "Handbook/Leave" --into hr --acl people --team people`.

You can import a space section by section, or one space after another: each page keeps its Confluence id (`confluence_id`), so a
later import skips the pages already in and links to them. Bring only one Confluence site into a repository: two sites can give different pages the same id. Confluence
Data Center isn't supported.

## Commands

| Command | What it does |
| --- | --- |
| `docsworth demo` | The web app on an example wiki, to look around: no GitHub and nothing to set up. A copy of its own, in your system's temporary folder, removed when you stop it. `--port`, `--no-open`. Needs git. |
| `docsworth init [dir]` | Scaffold config, CODEOWNERS, `knowledge/index.md`, a glossary and a writing guide. `--knowledge-root docs` makes an existing folder the knowledge root, and writes no page into one that has pages. In GitHub mode, refuses an org that isn't a GitHub organization. Never overwrites. |
| `docsworth lint [dir]` | Frontmatter, CODEOWNERS ownership, links and duplicate ids. In GitHub mode, also asks GitHub whether each CODEOWNERS team exists, is visible and can write to the repo, since GitHub ignores one that can't (`--offline` skips it). Exit 1 on errors; overdue pages only warn. |
| `docsworth adopt [dir] [--team t] [--dates-from repo…]` | Existing pages get the frontmatter they lack, as drafts, and route links become `.md` links; lists what it can't settle. `--dates-from` dates pages copied from other repos by their content's history there, and names each one's file there in `sources` (`--no-sources` doesn't). Working tree only; `--dry-run`. |
| `docsworth import confluence:<KEY> [dir] [--only p…] [--skip p…]` | A Confluence Cloud space becomes draft pages under `knowledge/confluence/`, with their images and links. Needs `CONFLUENCE_BASE_URL`, `CONFLUENCE_EMAIL` and `CONFLUENCE_API_TOKEN`. Leaves out restricted pages and lists them. Working tree only; `--dry-run`. |
| `docsworth import <export> [dir] [--only p…] [--skip p…]` | An unzipped Notion export (Markdown & CSV) becomes draft pages under `knowledge/notion/`, with their images and links, a database as a folder with a table (`--no-tables` leaves it on its page); lists what it left out. `--only` and `--skip` pick sections. `--acl` lets only one team read them, since Notion's permissions aren't in an export. Working tree only; `--dry-run`. |
| `docsworth verify <paths…>` | The draft or canonical pages under the paths become canonical, verified today, and each of their `sources` is pinned to its repository's current commit (its first, where it was written with none), saying whether the file changed since its old pin, with a link to the change. Lists the files the pages name that changed since they were last verified. Working tree only; `--dry-run`. |
| `docsworth drafts [dir]` | The verify queue: draft pages, newest content first, with each one's owner and SLA state. A draft whose `sources` changed since it was copied is marked `re-sync`, with a link to the change. `--no-sources` skips GitHub. |
| `docsworth stale [dir]` | Pages past their review SLA or without a team owner, with the files an overdue page names that changed since it was verified, then drafts past their review date (listed apart: a draft isn't verified yet), then pages whose `sources` (the files they describe) changed since they were verified, each with a link to the change, then pages with a problem reported (who and when). `--diff` shows the lines that changed in each file; `--no-sources` skips GitHub. |
| `docsworth affected [dir] --base origin/main` | The pages that describe what this change touches: those that name a changed file in `sources` or in their text, and the runbooks of the alerts it changes. For a pull request's checks (`init --ci` adds a workflow that lists them in its summary and notes them on its files) or before opening one. Names only pages everyone can see, and counts the rest. `--fail` exits 1 where a page names a changed file in `sources`, or is a changed alert's runbook, and the change doesn't edit it; `--sources-only`, `--json`, `--markdown`, `--annotations`. For pages kept in another repository, `--code` and `--repo`. |
| `docsworth unlock [dir]` | In a folder with no GitHub repository: removes the lock that a write left when its process stopped part-way, once that process is gone. |
| `docsworth session-context [dir]` | What the Claude Code plugin tells each new session of this repository: how many pages, whose, and the pages you picked. |
| `docsworth describes <file> [dir]` | The pages that describe a file, by the same rules: before you change it, or for a hook of your agent's. `--json`; `--brief` prints only the sentence an agent is told, or nothing. The file can be in another repository's checkout, known by its `origin`. Names only pages everyone can see. |
| `docsworth duplicates [dir]` | Pages that hold largely the same text, in groups, with what's known of which is the original: which is verified, which names source files, which came first. You decide, and `supersedes` records it. It looks for copied text, so a copy someone reworded isn't found. It compares only pages you can see, and changes nothing. `--json`. |
| `docsworth alerts <rules…> [--dir <repo>]` | Which alerts link to a runbook you can trust. Reads Prometheus, Loki, `PrometheusRule` and Grafana rule files (files, folders, or `-` for standard input), and says for each alert whether its `runbook_url` is a page here that's canonical and inside its review date, or is overdue, a draft, deprecated, gone, or not there at all. `--severity critical,page` checks those alone; `--fail` exits 1 for CI; `--json`. Offline: it opens no link. |
| `docsworth freshness [dir] [--older-than 365d]` | No init needed: in any git repository's docs folder, how many pages no commit has changed in over a year, by folder, and how many are past a review date in their frontmatter (Docsworth's, or the tech-docs gem's `last_reviewed_on`). A page moved without edits, or whose frontmatter alone changed, keeps its date. Then the pages that name a file in the repository (a link, or a path in a code span or a code block, alone or in a command) that's gone now, and existed since the line naming it was written, with the commit that removed it; plans and specs apart. Read-only; `--json`. |
| `docsworth coverage [dir] [--html f]` | Percentage team-owned and percentage verified within SLA, by team (a draft counts as not verified); optional static dashboard (`--html`, pro). |
| `docsworth digest [dir] [--send]` | **Pro.** Weekly per-team digest: overdue, due, changed since verified, pages whose `sources` changed (with a link to the change, in the team's own channel), problems reported, most read by agents, and how long each has waited. `digest.backup` in the config names a second team, told where nobody has answered for so many days. Prints unless `--send`; `--no-sources` skips GitHub. |
| `docsworth mcp [dir]` | The MCP server (stdio): `search`, `read`, `list`, `stale`, `propose_edit`, `verify`, `draft_page`, `report_problem`, `check_pr`. Without `dir`, it serves `DOCSWORTH_KNOWLEDGE_DIR`, else the current directory. |
| `docsworth serve [dir]` | The web app at `127.0.0.1:4747` (overview, search, pages, teams, a link graph, capture), and the same server over HTTP for it and the browser extension, behind a token kept in your state directory (`--print-token`, `--rotate-token`, `--allow-extension <id>`). On macOS, started in a terminal, serve opens the web app in your browser already connected (`--no-open` skips it); a tab without the token asks you to paste the printed link. The extension connects with a click: from the web app's connection in the same browser, or, on macOS, through a dialog serve shows. |
| `docsworth service install [dirs…]` | The login service: one server for every registered repo, started at login (launchd on macOS, a systemd user unit on Linux), each repo at `127.0.0.1:4747/r/<name>/`. `service add <dir>` and `remove <name>` change the repos, `status` says how each is (exit 1 when something needs attention), `restart` starts it again, `uninstall` removes it. |
| `docsworth open [repo]` | Opens the web app connected to the login service: the repo named, the one you're in, or the list of repos. Off macOS it prints a link that works once, within a minute. |
| `docsworth compile [dir] [--check]` | **Pro.** Canonical runbooks → `skills/<id>/SKILL.md`; `--check` exits 1 on drift. |
| `docsworth mirror [dir]` | **Pro.** Read-only Confluence and Notion mirror into `.knowledge/mirror`, scored. |
| `docsworth mirror-purge [dir]` | **Pro.** Deletes the mirror's local copies, or one source's (`--source confluence`). |
| `docsworth promote <mirror-id> --owner-team t` | **Pro.** Draft PR copying a mirrored page into `knowledge/`. |
| `docsworth audit [dir] [--bench d]` | **Pro.** Audit report: coverage, stale and overlapping pages, DIY accuracy score. |
| `docsworth access-review [dir]` | **Pro.** Who can see, verify and approve what, per page and team, and per person with `--members`. |
| `docsworth usage-report [dir] [--since 30d]` | **Pro.** From the audit log: what agents asked for, by tool and team, the pages most often left out, and the searches no page was read after: with `audit_log.include_queries: true`, what they were for. |
| `docsworth bench run [dir]` | **Pro.** Citation benchmark: Claude on the raw wiki vs. the ungated layer vs. the gated layer. |

Commands marked pro are Docsworth pro's (`@docsworth-pro/pro`); without it installed, each exits 2 and
says so. `--as-of YYYY-MM-DD` evaluates SLAs on a fixed date, for reproducible reports. The pages are read as they are today, so
for a day gone by, one verified since counts as not verified: run it on that day's commit for that day's own figures.

## How it works

```
knowledge/*.md ──lint (CI)──▶ CODEOWNERS: one team per page
      │
      ├─▶ docsworth mcp ──▶ ACL filter (your GitHub teams) ──▶ citation gate ──▶ agent
      │                          propose_edit ──▶ PR only · verify ──▶ docsworth/verifications
      │                          report_problem ──▶ docsworth/comments
      ├─▶ docsworth serve ──▶ the web app: the same, and people's comments ──▶ docsworth/comments
      ├─▶ docsworth compile ──▶ skills/<id>/SKILL.md
Confluence / Notion ──docsworth mirror──▶ .knowledge/mirror (scored, never citable) ──promote──▶ PR
```

- [docs/format-spec.md](docs/format-spec.md): the format contract.
- [docs/security-model.md](docs/security-model.md): ACLs, writes and prompt injection.
  Note that `acl` narrows what agents are served; it isn't confidentiality inside one
  repo.
- [docs/enterprise/](docs/enterprise/README.md): for a security review. The two modes, what is
  inherited from GitHub, a responsibility matrix, a data-flow diagram and a pre-filled
  questionnaire. Vulnerabilities: [SECURITY.md](SECURITY.md).
- [docs/rollout.md](docs/rollout.md): org-wide rollout with managed settings.

## Try it on the example

```bash
npm install
```

```bash
npm run docsworth -- --as-of 2026-11-02 lint examples/acme
```

```bash
npm run docsworth -- --as-of 2026-11-02 coverage examples/acme --html coverage.html
```

```bash
npm run mirror-fixture -w @docsworth-pro/pro -- examples/acme
```

```bash
npm run docsworth -- --as-of 2026-11-02 audit examples/acme --out audit
```

## The wiki, always there

`docsworth serve` runs while its terminal does, one repo per port. For the web app and the
browser extension to be there whenever you want them, install the login service: one server
for every knowledge repo you register, started at login (launchd on macOS, a systemd user unit
on Linux).

```bash
docsworth service install ~/repos/team-knowledge ~/repos/my-notes
```

It registers the repos, starts the service, says whether each repo is ready, and on macOS opens
the app. From then on:

```bash
docsworth open
```

That opens the app already connected: inside a registered repo, that repo; elsewhere, the list
of repos. `docsworth open team-knowledge` opens that one. Each repo's app is at
`http://127.0.0.1:4747/r/<name>/`, and its header switches between them. A browser that isn't
connected yet shows **Connect**: on macOS, Docsworth shows a dialog, and you click **Allow**.
After that the browser stays connected, in every tab and after a restart, until you choose
**Disconnect this browser** in the app's Settings.

- `docsworth service status` says whether the service runs and how each repo is. It exits 1
  when something needs attention: a repo that can't start (with the reason), or a node or
  docsworth that moved since install (run `install` again). On macOS, once the service answers, it
  also says whether macOS holds its port, which keeps any other program from taking it, and being
  sent your browser's token, while the service restarts. If it doesn't, it names the command that
  fixes it.
- `docsworth service add <dir>` and `docsworth service remove <name>` change the repos, which
  are kept in `~/.config/docsworth/service.yaml`, and restart the service.
- `docsworth service start` starts it if it isn't running, and `docsworth service restart` starts it
  again, both as it is installed.
- `docsworth service uninstall` removes it from login, and keeps the list of repos and the token.

In GitHub mode the service asks `gh` for each repo's token; it never reads `GITHUB_TOKEN`. If
`gh` is signed in to more than one account, pin each repo's (`git config docsworth.githubUser
<login>` in it, as above). A repo that can't start, before the network is up at login say, is
tried again on its own. macOS keeps background services out of Documents, Desktop, Downloads
and iCloud Drive, so keep the repos elsewhere.

**A folder as a table.** Where a folder holds one kind of page (incidents, services, decisions), name its fields in
`.knowledge/config.yaml` and it opens as a table or a board, to sort, filter and group:

```yaml
collections:
  - folder: incidents
    fields:
      severity: { type: select, options: [sev1, sev2, sev3] }
      started: { type: date }
      services: { type: list }
    sort: -started
    group: severity
```

A page says its own under `fields:`, set in the app or by an agent, and reviewed like any change. Agents find pages
by them with `list`. See [Collections](docs/format-spec.md#collections).

### The Mac app

On a Mac with Apple silicon and macOS 15 or later, the web app can have an app of its own, with
tabs, menus and find, beside the browser rather than instead of it. It opens the login service
above, already connected. With no service yet, it asks for a folder, shows the files it would add,
and installs the service with the Node and CLI it carries. It joins a team's server by an invite
link too, and needs nothing else on the Mac for that.

Download the newest `Docsworth-<version>.dmg` from the [releases](https://github.com/docsworth/docsworth/releases)
(not every release has one: the newest is 0.10.0's), open it, and drag Docsworth to Applications. It's signed by RA Labs and checked by Apple. At its second start it asks
whether it may look for a new version once a day; **Docsworth > Check for Updates…** looks now.

Or build it from this repository, with Xcode installed:

```bash
npm ci && npm run build:desktop
cp -R packages/desktop/build/Docsworth.app /Applications/
```

One you built doesn't update itself. Quit it and move it to the Trash before you copy the new one, or the download,
in its place. Then log out and in again, so that a service the app installed runs the new version too.

- If an older docsworth installed your service, the app says so above the page, and **Update It** puts its own
  in place: the same folders, and you stay signed in. If a folder no longer works then, the old service comes back
  by itself, and the app says why. For a folder on another drive, macOS asks first whether the service may read it. The service then needs the app, and stops if you delete it. To keep the service
  from npm, update that instead: `npm install -g @docsworth/cli`, then `docsworth service install`. Until one of
  them, the app may show **Connect**, as a browser does. It uses any other service you installed from npm as it
  is, and changes how it's installed only when its files are gone.
- **Connections** in the menu bar switches between this Mac and each team, and removes a team:
  through its own **Disconnect**, so the server revokes the app's sign-in, and then its data here. The app forgets
  a team's sign-in after 30 days without a click on its pages, and you join again with a new invite.
- **Docsworth > Remove Docsworth's Service…** removes the login service if the app installed it.
  Your folders and the list of them stay.
- **Before you delete the app,** remove each team and then its service, both as above. Left alone, a
  team's sign-in goes on working, and the service can't start without the app. What the app keeps is in
  `~/Library/WebKit/io.github.docsworth.mac`, the folders of that name in `~/Library/Caches` and
  `~/Library/HTTPStorages`, and `~/Library/Preferences/io.github.docsworth.mac.plist`.

## Running a team server

The login service can be one server for a team: each person reaches it from their own machine,
in their browser or the extension, as themselves. It runs on one machine, as a GitHub machine
account of its own, behind a TLS front; Docsworth itself still listens on `127.0.0.1` only.
Agents stay as they are, each running `docsworth mcp` against its person's clone.

1. **The machine account.** Make a GitHub account for the server, add it to the org, and give
   it push access to each knowledge repo. On the server's machine, sign `gh` in as it (`gh`'s
   login asks for `repo` and `read:org`, which it needs), and pin it in each repo:
   `git config docsworth.githubUser <its login>`.
2. **The front.** It gives the server an https address, and forwards to its port.
   - **With Tailscale** (people on the tailnet only): turn on HTTPS for the tailnet in its
     admin console, then, on the server's machine:

     ```bash
     tailscale serve --bg 4747
     ```

     `tailscale serve status` shows the address, `https://<machine>.<tailnet>.ts.net`.
   - **With Caddy** (a name in your DNS that points at the machine, ports 80 and 443 open),
     whose Caddyfile is:

     ```
     docs.example.com {
         reverse_proxy 127.0.0.1:4747
     }
     ```

     Caddy gets the certificate itself.
3. **The registry.** Add the address to `~/.config/docsworth/service.yaml`, then restart the
   service (`docsworth service install`, as when it was installed):

   ```yaml
   team:
     origin: https://docs.example.com
   ```

   `docsworth service status` then checks that the front reaches this server, and that the
   machine account can read the org's teams. It names any team the account can't list (a
   secret team it isn't on): until that's fixed, that team's pages are hidden from everyone.
4. **Invite people.** GitHub must give each person read access to a repo the server serves.

   ```bash
   docsworth service invite alice
   ```

   prints a link that works once, until it expires (a day, or `--expires`, at most 7 days).
   Send it to that person alone. They open it and click **Connect**: their browser stays
   connected, in every tab and after a restart, until they choose **Disconnect this
   browser** in Settings, which revokes its token on the server. In Settings, **Make a link**
   connects another browser, or the extension: in its options, **Use an invite link**.

**People without GitHub.** Someone in support or sales, or a contractor, can read and comment with no GitHub account, as a guest. They see the pages
everyone who can read the repo may see (`acl: internal`), never a team's, and change none.

1. In the knowledge repo, through a pull request, set `guests: internal` under `policy:` in `.knowledge/config.yaml`. Look through your internal pages first: each
   guest will be able to read them. Have everyone on Docsworth 0.10.1 by then, since an older one refuses a config with this key. Then update the server's checkout.
2. On the server's machine:

   ```bash
   docsworth service invite --guest "Sam Lee"
   ```

   prints a link for them, as for anyone. Their access ends after 90 days, or `--days`, and the same command again renews it. Nobody at GitHub will tell
   the server when a guest leaves: `docsworth service revoke --guest "Sam Lee"` ends it at once. With several repos that take guests, `--repo <name>` says which.

`docsworth service people` lists who has which clients, and `docsworth service revoke alice`
ends every one of them at once (`revoke <token id>`, one client). Every PR is opened by the
machine account, with the person as co-author. What each person can reach, and what team mode
costs: [docs/security-model.md](docs/security-model.md#team-mode-team-in-the-services-registry).

## Browser extension

A side panel for Chrome (and other Chromium browsers) over `docsworth serve`. From the panel
you can search and read pages, or suggest an addition to one.

**Saving what you read.**
- **From the menu:** on any page, right-click and choose **Save page to Docsworth**, or
  select some text and choose **Save selection to Docsworth**.
- **From the panel:** **Save this page** and **Save the selection** read the tab you opened
  the panel from with the toolbar button.
- **In Gmail:** a **Save to Docsworth** button beside a thread's subject.

The page's main content or the selection arrives as markdown, with its headings, links,
code blocks and tables, and without what the page hides or its navigation. The panel first
shows the pages that may already cover it, each with **Add the capture here**, then a draft
page filled from it, with its source. Nothing is written until you open the PR. The
extension isn't in the Chrome Web Store yet: build it and load it unpacked.

```bash
npm run build -w @docsworth/extension
```

1. In Chrome, open `chrome://extensions`, turn on **Developer mode**, choose **Load
   unpacked** and pick `packages/extension/dist`. Its id is fixed by the key in its
   manifest, so the server answers it as it is.
2. Install the login service (above), or start a server for one repo:

   ```bash
   docsworth serve
   ```

3. In the side panel (or the extension's options), choose **Connect**. When the web app is
   already connected in this Chrome (`docsworth open`, say), that's all: the extension takes
   the same connection from it, with no dialog. Otherwise, on macOS, Docsworth shows a
   dialog: choose **Allow**. The extension keeps the token, across Chrome restarts, until you
   choose **Disconnect** in its options; while it does, its toolbar icon is a blue D, and grey
   without one. With the login service serving several repos, the panel's header chooses which
   one it reads.

   Without the dialog (off macOS, or with no display), open the web app with the link `serve`
   printed, then choose **Connect** in the extension; or open **Advanced** in the extension's
   options and paste that link (`docsworth serve --print-token` shows the token). A
   development build with another id also needs `--allow-extension <its id>`.

   For a [team server](#running-a-team-server), choose **Use an invite link** in the
   extension's options, and paste a link: **Make a link** in the web app's Settings gives you
   one, or ask its admin. Chrome asks to let the extension reach that server, and then it
   connects as you. **Disconnect** there revokes its token on the server.

What it can reach and keep, and why the token is safe from pages:
[docs/security-model.md](docs/security-model.md#the-browser-extension).

**Gmail checklist.** Gmail's markup isn't a contract. The tests run against Gmail-shaped
fixtures, so check these by hand, signed in, after loading a new build:

- [ ] An open thread shows **Save to Docsworth** beside its subject. The inbox list shows
  none.
- [ ] Clicking it opens the side panel with "From Gmail", related pages, and a draft whose
  title is the subject and whose body is the expanded messages, each with its sender's name
  and no addresses.
- [ ] Moving to another thread moves the button with it. Clicking it while a draft is open
  shows "Another capture is waiting" rather than replacing the draft.
- [ ] A thread with collapsed messages captures only the expanded ones: expand what you
  want in the draft first.

## Using it with a team?

We'd like a few teams to run Docsworth on their real docs, and we'll help:

- **A free 30-minute setup.** We pair with you on your own docs: adopt the pages you
  already have, put an owning team on each, and see which are past their review date. You
  keep it running.
- **Design partners.** A team that wants to go further gets six months of Docsworth pro free
  (the Confluence and Notion mirror, the weekly owner digest, the admin reports), in return
  for 25 real questions with the pages that answer them, and a case study.
- **A pro trial.** 30 days of pro, on request, before you buy anything.

To ask for any of these, open a
[Try it with us](https://github.com/docsworth/docsworth/issues/new?template=try-it-with-us.yml)
issue. Issues are public, so a line about your team and where your docs live is enough. We'll
set up a call from there.

## Development

The one verify target is `npm test`: a typecheck and the vitest suite, including an MCP
end-to-end test and the ACL matrix. It also builds, packs and installs the real tarball.
See [AGENTS.md](AGENTS.md), and [docs/releasing.md](docs/releasing.md) for releases.

## Status

v0.10. What's in it, and what hasn't been verified against the real thing yet, is in the
release notes for [0.3.0](docs/release-notes/v0.3.0.md), [0.3.1](docs/release-notes/v0.3.1.md),
[0.3.2](docs/release-notes/v0.3.2.md), [0.3.3](docs/release-notes/v0.3.3.md),
[0.4.0](docs/release-notes/v0.4.0.md), [0.5.0](docs/release-notes/v0.5.0.md),
[0.6.0](docs/release-notes/v0.6.0.md), [0.7.0](docs/release-notes/v0.7.0.md),
[0.8.0](docs/release-notes/v0.8.0.md), [0.9.0](docs/release-notes/v0.9.0.md),
[0.9.1](docs/release-notes/v0.9.1.md), [0.10.0](docs/release-notes/v0.10.0.md),
[0.10.1](docs/release-notes/v0.10.1.md) and [0.10.2](docs/release-notes/v0.10.2.md).

## License

Apache-2.0. Docsworth pro (`@docsworth-pro/pro`: the mirror connectors, digest, reports,
the SIEM audit sink and the benchmark) is a separate package under its own, proprietary
licence. The web app and the browser extension bundle open-source packages, and each one's
licence ships beside them, in `THIRD-PARTY-NOTICES.txt`.
