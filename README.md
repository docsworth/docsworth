# Docsworth

[![docsworth/docsworth MCP server](https://glama.ai/mcp/servers/docsworth/docsworth/badges/score.svg)](https://glama.ai/mcp/servers/docsworth/docsworth)

**Your coding agent knows the repo it's in. Docsworth gives it what that repo doesn't
hold.**

Another team's runbook, a procedure that spans repositories, the ops knowledge kept outside
the code: Docsworth keeps it as markdown pages in a git repo of your own. Every page has
exactly one owning team in CODEOWNERS and a review date. Agents reach the pages through an
MCP server that cites only pages a team has verified within their review window. Everything
else comes back from `search` and `read` without its text, as *excluded: past review date,
owned by platform*, unless an agent asks for it to update the page. So the agent names the
team to ask, rather than following steps that may have gone stale.

![Claude Code in the checkout service's repo, answering from another team's runbooks](docs/demo.gif)

*Claude Code with the Docsworth plugin, in the repo of a service called checkout; the pages
are this repo's [example](examples/acme). Asked how to roll back a deploy, it answers from
platform's runbooks and cites them. Asked how to scale up the cluster, it finds platform's
runbook past its review date, so it won't give the steps, and names platform as the team to
ask. A real session, with only the idle time cut.*

- **Customer-owned git.** Plain markdown in your GitHub repo; no lock-in, and it reviews
  like code.
- **Enforced ownership.** `docsworth lint` fails CI unless each page's CODEOWNERS rule names
  exactly one team, and that team matches the page.
- **Citation gate.** Only `canonical` pages inside their SLA are citable. The gate is
  fixed and not configurable.
- **PR-only writes.** Agents propose edits and owners verify pages through pull
  requests. Nothing writes to the default branch.
- **Polish without drift.** Agents can restructure and reword a page as a `polish`
  PR. The server refuses one that changes a code block, inline code, a link, a number
  or a negation word. The check reads pages as CommonMark does, and is fuzzed against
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

It counts the pages no commit has changed in over a year, by folder, and the pages past a review date in their frontmatter. It also lists the pages that name a file in the repository that's gone since they were written, with when it went. It only reads.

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
lints every PR and every push to `main`.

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

**Codex, or another MCP client.** The server is plain stdio:

```bash
codex mcp add docsworth -- npx -y @docsworth/cli mcp /path/to/your-knowledge-repo
```

Codex starts MCP servers with a minimal environment, so a `GITHUB_TOKEN` exported in your
shell doesn't reach Docsworth. If you've run `gh auth login`, there's nothing to do.
Otherwise add `env_vars = ["GITHUB_TOKEN"]` under `[mcp_servers.docsworth]` in
`~/.codex/config.toml`.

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
- on an MkDocs site, a directory's `index.md` or `README.md` takes its directory's id:
  MkDocs serves it there, whatever its id;
- its owner comes from CODEOWNERS, else `--team`;
- a route link like `/guides/setup` becomes a relative link to the file,
  `../guides/setup.md`;
- keys a site generator keeps, such as `sidebar_position`, go in `frontmatter.extra_fields`;
- images a site serves from its `static/` directory (`/img/x.png`) get a hint naming the
  `static_dirs` line to add, after which lint reads them there.

A page or link it can't settle stays as it is, listed, and lint fails it until it's fixed
by hand: a Docusaurus category index like `guides/index.md` (an id would move its URL), two
pages with one file name, a link to nothing. `--dry-run` reports and writes nothing.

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

If the site stays up, set `site_url` (`https://docs.example.com/docs/`) in the config.
Then a link to a page someone can't see reads `[restricted page]` by its full URL on the
site, as it already does by its route. A link without an extension that names nothing
reads `[restricted page]` too: a route can't be told from a hidden page's.

## Commands

| Command | What it does |
| --- | --- |
| `docsworth init [dir]` | Scaffold config, CODEOWNERS, `knowledge/index.md`, a glossary and a writing guide. `--knowledge-root docs` makes an existing folder the knowledge root, and writes no page into one that has pages. In GitHub mode, refuses an org that isn't a GitHub organization. Never overwrites. |
| `docsworth lint [dir]` | Frontmatter, CODEOWNERS ownership, links and duplicate ids. In GitHub mode, also asks GitHub whether each CODEOWNERS team exists, is visible and can write to the repo, since GitHub ignores one that can't (`--offline` skips it). Exit 1 on errors; overdue pages only warn. |
| `docsworth adopt [dir] [--team t] [--dates-from repo…]` | Existing pages get the frontmatter they lack, as drafts, and route links become `.md` links; lists what it can't settle. `--dates-from` dates pages copied from other repos by their content's history there, and names each one's file there in `sources` (`--no-sources` doesn't). Working tree only; `--dry-run`. |
| `docsworth verify <paths…>` | The draft or canonical pages under the paths become canonical, verified today, and each of their `sources` is pinned to its repository's current commit, saying whether the file changed since its old pin, with a link to the change. Working tree only; `--dry-run`. |
| `docsworth drafts [dir]` | The verify queue: draft pages, newest content first, with each one's owner and SLA state. A draft whose `sources` changed since it was copied is marked `re-sync`, with a link to the change. `--no-sources` skips GitHub. |
| `docsworth stale [dir]` | Pages past their review SLA or without a team owner, then drafts past their review date (listed apart: a draft isn't verified yet), then pages whose `sources` (files in other repositories) changed since they were verified, each with a link to the change. `--no-sources` skips GitHub. |
| `docsworth freshness [dir] [--older-than 365d]` | No init needed: in any git repository's docs folder, how many pages no commit has changed in over a year, by folder, and how many are past a review date in their frontmatter (Docsworth's, or the tech-docs gem's `last_reviewed_on`). A page moved without edits keeps its date. Then the pages that name a file in the repository (a link, or a path in an inline code span) that's gone now, and existed since the line naming it was written, with the commit that removed it; plans and specs apart. Read-only; `--json`. |
| `docsworth coverage [dir] [--html f]` | Percentage team-owned and percentage verified within SLA, by team; optional static dashboard (`--html`, pro). |
| `docsworth digest [dir] [--send]` | **Pro.** Weekly per-team digest: due, overdue, most read by agents. Prints unless `--send`. |
| `docsworth mcp [dir]` | The MCP server (stdio): `search`, `read`, `list`, `stale`, `propose_edit`, `verify`, `draft_page`, `check_pr`. Without `dir`, it serves `DOCSWORTH_KNOWLEDGE_DIR`, else the current directory. |
| `docsworth serve [dir]` | The web app at `127.0.0.1:4747` (overview, search, pages, teams, a link graph, capture), and the same server over HTTP for it and the browser extension, behind a token kept in your state directory (`--print-token`, `--rotate-token`, `--allow-extension <id>`). On macOS, started in a terminal, serve opens the web app in your browser already connected (`--no-open` skips it); a tab without the token asks you to paste the printed link. On macOS the extension connects with a click: serve shows a dialog for the code it displays. |
| `docsworth compile [dir] [--check]` | **Pro.** Canonical runbooks → `skills/<id>/SKILL.md`; `--check` exits 1 on drift. |
| `docsworth mirror [dir]` | **Pro.** Read-only Confluence and Notion mirror into `.knowledge/mirror`, scored. |
| `docsworth promote <mirror-id> --owner-team t` | **Pro.** Draft PR copying a mirrored page into `knowledge/`. |
| `docsworth audit [dir] [--bench d]` | **Pro.** Audit report: coverage, stale and overlapping pages, DIY accuracy score. |
| `docsworth bench run [dir]` | **Pro.** Citation benchmark: Claude on the raw wiki vs. the ungated layer vs. the gated layer. |

Commands marked pro are Docsworth pro's (`@docsworth-pro/pro`); without it installed, each exits 2 and
says so. `--as-of YYYY-MM-DD` evaluates SLAs on a fixed date, for reproducible reports.

## How it works

```
knowledge/*.md ──lint (CI)──▶ CODEOWNERS: one team per page
      │
      ├─▶ docsworth mcp ──▶ ACL filter (your GitHub teams) ──▶ citation gate ──▶ agent
      │                                         propose_edit / verify ──▶ PR only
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
2. Start the server:

   ```bash
   docsworth serve
   ```

3. In the side panel (or the extension's options), choose **Connect**. On macOS, Docsworth
   shows a dialog: type the 4-character code the extension shows, and choose **Allow**. The
   extension keeps the token, across Chrome restarts, until you choose **Disconnect** in its
   options.

   Without the dialog (off macOS, or with no display), open **Advanced** in the extension's
   options and paste the link `serve` printed (`docsworth serve --print-token` shows the
   token). A development build with another id also needs `--allow-extension <its id>`.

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

v0.7. What's in it, and what hasn't been verified against the real thing yet, is in the
release notes for [0.3.0](docs/release-notes/v0.3.0.md), [0.3.1](docs/release-notes/v0.3.1.md),
[0.3.2](docs/release-notes/v0.3.2.md), [0.3.3](docs/release-notes/v0.3.3.md),
[0.4.0](docs/release-notes/v0.4.0.md), [0.5.0](docs/release-notes/v0.5.0.md),
[0.6.0](docs/release-notes/v0.6.0.md) and [0.7.0](docs/release-notes/v0.7.0.md).

## License

Apache-2.0. Docsworth pro (`@docsworth-pro/pro`: the mirror connectors, digest, reports,
the SIEM audit sink and the benchmark) is a separate package under its own, proprietary
licence. The web app and the browser extension bundle open-source packages, and each one's
licence ships beside them, in `THIRD-PARTY-NOTICES.txt`.
