# Docsworth for Claude Code

Docsworth keeps a team's engineering knowledge as markdown pages in a git repository the
team owns: runbooks, decisions, service pages. Each page names an owning team and a review
date. This plugin gives Claude Code the Docsworth MCP server, a pointer to it at the start of
each session, and five skills.

- Claude cites only pages that are canonical and inside their review window.
- For every other page it names the team that owns it.
- It changes pages only through pull requests.

## What it adds

- **The `docsworth` MCP server.**
  - **Read tools:** `search`, `read`, `list` and `stale`, and `check_pr`, which reports on a
    pull request the write tools opened: open, merged or closed, and its reviews.
  - **Write tools:** `propose_edit`, `draft_page` and `verify`. `propose_edit` and `draft_page`
    open a pull request for the page's owning team; `verify` records an owner's verification of
    a canonical page on the `docsworth/verifications` branch, with no PR (a draft's opens one
    that makes it canonical). A member of the owning team can draft a page verified, so it's
    citable once its PR is merged, and add a team's pages to one PR. Nothing is written to a
    default branch.
- **A pointer at the start of each session** (a `SessionStart` hook). Before your first message,
  Claude reads one paragraph:
  - that a team knowledge base is connected;
  - how many canonical pages it has, of which types, and which teams own them;
  - to search it first for what the working tree doesn't hold: other teams' services,
    procedures that span repositories, and ops runbooks;
  - the ids of the pages your repository picked for every session, to `read` when their subject
    comes up.

  The MCP server's own instructions arrive a few seconds into a session, behind a tool
  search, often after Claude has already answered from the files it has.
  - **It names only the pages your repository picks,** by id: those `session_pages` in
    `.knowledge/config.yaml` lists, and of them only the ones any reader may see and can cite
    now. It holds no title or other text a page's author wrote, and names no page the config
    doesn't list.
  - It counts only the pages any reader of the repository may see. Pages limited to a team
    (`acl`) never reach a count, a type, a team name or an id.
  - **It's offline:** it reads the clone on disk.
  - **It says nothing** without a knowledge repository, or before the CLI it runs is on this
    machine.
  - **To turn it off,** set `DOCSWORTH_SESSION_CONTEXT=off`.
  - **To see what it says:** `docsworth session-context <repo>`.
- **Five skills.**
  - `draft-runbook` turns incident notes into a draft runbook.
  - `memory-to-pages` offers Claude's memory notes about the project (its `project` and
    `reference` notes) to the team as draft pages. You see each one in full and choose its
    team and audience, and nothing opens without your yes. A note that looks like it holds
    a token or key is held back, named only by file and line.
  - `update-after-incident` proposes fixes to the pages a postmortem touched.
  - `verify-page` walks an owner through re-verifying a page.
  - `polish-page` tidies a page without changing what it says.

## Install

In Claude Code 2.1.275 or later:

```
/plugin install docsworth --marketplace docsworth/docsworth
```

In an earlier version, add the marketplace first with `/plugin marketplace add
docsworth/docsworth`, then run `/plugin install docsworth@docsworth`.

## Setup

1. **A knowledge repository.** Install the CLI with `npm install --global @docsworth/cli`.
   In your knowledge repository, `docsworth init --team <team>` writes its config, and
   `docsworth adopt` brings in markdown you already have. The
   [quickstart](https://github.com/docsworth/docsworth#5-minute-quickstart) takes five
   minutes.
2. **Where it is.** Set `DOCSWORTH_KNOWLEDGE_DIR` to its local clone. Without it, the server
   reads the project Claude Code is running in. With a knowledge repo per project, install
   the plugin at local scope in each and set the variable in that project's
   `.claude/settings.local.json`
   ([how](https://github.com/docsworth/docsworth#a-knowledge-repo-per-project)).
3. **Optional: your own CLI.** Set `DOCSWORTH_BIN` to the absolute path of an installed
   `docsworth`, and the plugin runs that instead of the published package. That's how you use
   Docsworth pro, a separately licensed package this plugin doesn't include.

## If Claude doesn't use it

- **`/mcp` shows `docsworth` as failed.** Claude Code gives a server 30 seconds to connect,
  and the server starts in about a second. But when many sessions start at once, as when the
  desktop app reopens them, several servers can miss that limit together. Claude Code then
  leaves the server out for the rest of the session. Reconnect it from `/mcp`, or raise the
  limit with `MCP_TIMEOUT=60000` (milliseconds) in the environment Claude Code runs in.
- **A headless run (`claude -p`, CI, the Agent SDK) can't ask before a tool runs,** so it
  refuses Docsworth's tools. Allow the read tools, with `--allowedTools` or in the project's
  `.claude/settings.json` under `permissions.allow`:

  ```
  mcp__plugin_docsworth_docsworth__search
  mcp__plugin_docsworth_docsworth__read
  mcp__plugin_docsworth_docsworth__list
  mcp__plugin_docsworth_docsworth__stale
  ```

## What it runs, reads and sends

**What it runs.**
- `node scripts/docsworth-mcp.mjs` starts the server with `npx -y @docsworth/cli@<version> mcp`,
  from your home directory. `<version>` is this plugin's own version, in
  `.claude-plugin/plugin.json`.
- The first time, npm downloads exactly that version of `@docsworth/cli`, never a newer one. It comes from the
  registry your npm configuration names outside any project (your user or global `.npmrc`),
  which is `registry.npmjs.org` by default. A project's own `.npmrc` can't redirect it.
- **After that, it skips npx.** It runs the copy npx installed for that version, in its own
  process: one node, with no registry lookup. It looks only in the directory npx names for
  that exact version, under npm's cache (`npm_config_cache`, else `~/.npm`), and runs the
  copy only if its name and version match, the check npx makes itself.
- With `DOCSWORTH_BIN` set, the plugin runs that executable instead and downloads nothing.
  When it's an `@docsworth/cli` install's `dist/cli.js`, or a link to it as `npm install
  --global` makes, it runs in the plugin's own process.
- `node scripts/docsworth-session-start.mjs`, the session pointer, runs that same CLI, in its
  own process too. With neither `DOCSWORTH_BIN` nor npx's copy here yet, it says nothing and
  never downloads.

**What it reads.**
- The knowledge repository on disk, and its git history and status. The session pointer
  reads only its pages and config, and, when the config names a GitHub repository, whether a
  token is set, the way the server finds one (`gh auth token` reads it from `gh`'s store). It
  sends nothing.

**What it writes on your machine.**
- Nothing, unless the repository's `.knowledge/config.yaml` turns logging on:
  - `audit_log` writes an audit log of tool calls under `$XDG_STATE_HOME/docsworth/`
    (`~/.local/state/docsworth/` by default);
  - `usage_log` writes the ids of pages read to `.knowledge/usage.jsonl`.

**What it sends.**
- Only when the repository's config names a GitHub repository (`github.repo`). Then the
  server uses your GitHub token, from the first of these that is set:
  1. `GITHUB_TOKEN`;
  2. `GH_TOKEN`;
  3. `gh auth token`, for the account the repository names in `git config
     docsworth.githubUser` (or `DOCSWORTH_GITHUB_USER`), else for `gh`'s active account.
- It sends the token only to GitHub's API: `api.github.com`, or the GitHub Enterprise Server
  API in `DOCSWORTH_GITHUB_API_URL`. A config's `github.api_url` can't choose it, since the
  config may come from a branch you're reviewing: if it names another API, the server
  refuses to start and says to set the variable. It uses GitHub for four things:
  - to learn who you are and which teams you're in, so you see only pages your teams may
    read;
  - to read pages;
  - to open the pull requests the write tools make;
  - to read those pull requests back (`check_pr`).
- **With Docsworth pro, run through `DOCSWORTH_BIN`,** the config's `audit_http` block can
  also send each audit event to your own collector, such as a SIEM or a log pipeline:
  - to the URL in the environment variable its `url_env` names, over HTTPS;
  - with a bearer token from the variable its `token_env` names, if that's set.

  The published package this plugin runs has no such sink.

**What it never sends.**
- No telemetry, analytics or usage data, to the plugin's authors or anyone else.
- Page text reaches the model only as tool results in your Claude Code session, like any
  file Claude reads.

## Privacy policy

- **Data collection.** The plugin and its server collect no personal data. Nothing is sent to
  Docsworth's authors.
- **Use and storage.** Pages stay in your repository, on your machine and on GitHub. The
  write tools put page text into commits and pull requests in that repository. The optional
  logs stay on your machine.
- **Third parties.** Only as the previous section says:
  - **GitHub** receives your token and the server's requests, when the repository is on
    GitHub;
  - **npm** serves the CLI download;
  - **your own audit collector** receives audit events, if you run pro with `audit_http`
    configured.
- **Retention.** Commits and pull requests that the write tools open stay in your
  repository's history for as long as GitHub keeps it. Closing a pull request or deleting a
  page doesn't remove its text from git history. The audit log, when you enable it, keeps daily files for
  `audit_log.retention_days`, 365 days by default, then deletes them. The usage log stays until
  you delete it.
- **Contact.** [github.com/docsworth/docsworth/issues](https://github.com/docsworth/docsworth/issues).

## Licence

Apache-2.0. The source, this plugin included, is at
[github.com/docsworth/docsworth](https://github.com/docsworth/docsworth).
