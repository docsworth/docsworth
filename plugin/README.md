# Docsworth for Claude Code

Docsworth keeps a team's engineering knowledge as markdown pages in a git repository the
team owns: runbooks, decisions, service pages. Each page names an owning team and a review
date. This plugin gives Claude Code the Docsworth MCP server, a word when Claude changes a file
that a page describes, a pointer to the server at the start of each session, and seven skills.

- Claude cites only pages that are canonical and inside their review window.
- For every other page it names the team that owns it.
- It changes pages only through pull requests. In a folder with no GitHub repository, it changes the
  folder's files, and Claude doesn't cite a change until a person on the page's team verifies it.

## What it adds

- **The `docsworth` MCP server.**
  - **Read tools:** `search`, `read`, `list` and `stale`, and `check_pr`, which reports on a
    pull request the write tools opened: open, merged or closed, and its reviews.
  - **Write tools:** `propose_edit`, `draft_page`, `verify` and `report_problem`. `propose_edit` and `draft_page`
    open a pull request for the page's owning team; `verify` records an owner's verification of
    a canonical page on the `docsworth/verifications` branch, with no PR (a draft's opens one
    that makes it canonical). A member of the owning team can draft a page verified, so it's
    citable once its PR is merged, and add a team's pages to one PR. `report_problem` tells a page's
    team that a step failed when you don't know the fix: a comment under the page, on the
    `docsworth/comments` branch. Nothing is written to a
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
  - **It waits for a slow machine:** well under a second as a rule, a few on one that's busy with builds. A session's start waits
    for it 15 seconds at most, and then goes on without it.
  - **It says nothing** without a knowledge repository, or before the CLI it runs is on this
    machine.
  - **To turn it off,** set `DOCSWORTH_SESSION_CONTEXT=off`.
  - **To see what it says:** `docsworth session-context <repo>`.
- **A word when Claude changes a file that a page describes** (a `PostToolUse` hook on `Edit`, `Write`, `MultiEdit` and `NotebookEdit`). A page
  says why `scripts/deploy.sh` waits 90 seconds, and Claude is about to build on an edit that took the wait out. It's told: "1 page in your team's
  knowledge base describes `scripts/deploy.sh`", and to check the change against it, with a search for that path.
  - **Right after the edit,** once for a file, for five files at most in a session. It never blocks or refuses an edit.
  - **It waits for a slow machine:** the edit is made by then, and the turn waits for it, about a second or less as a rule, a few on a machine that's busy
    with builds, and 15 seconds at most. Cut off there, it's asked again at the file's next edit. After three in an hour that gave no answer, a
    session's edits aren't asked about until the hour is up.
  - **A page that names the file's folder** in `sources` is told of once a session, for all the files in it.
  - **It names no page,** and holds nothing a page's author wrote: only how many there are, and the path Claude gave. Pages limited to a team (`acl`) aren't counted.
  - **Only for pages worth stopping for:** ones Claude can cite now, that name the file in `sources`, or by its whole path in their text. Not
    decisions, plans or dated pages by their text, nor for a file that's always changing, nor for a document such as a README.
  - **Which files:** with the pages in your code's own repository, any file of it. With `DOCSWORTH_KNOWLEDGE_DIR` elsewhere, the files pages name in
    `sources`, in a checkout whose `origin` is that repository on github.com.
  - A file changed by a shell command isn't seen.
  - **It's offline,** and says nothing in the cases the pointer does. `DOCSWORTH_SESSION_CONTEXT=off` turns both off.
  - **To see what it says of a file:** `docsworth describes --brief <file> <repo>`, and `docsworth describes <file> <repo>` for the pages.
- **Seven skills.**
  - `follow-runbook` takes an alert, or a runbook's link, finds the page, and says whether it can be relied on. Then it
    goes through it with you one step at a time. It waits for your yes before a command that changes anything, unless you
    tell it to go on without asking. Even then it stops before a delete.
  - `draft-runbook` turns incident notes into a draft runbook.
  - `memory-to-pages` offers Claude's memory notes about the project (its `project` and
    `reference` notes) to the team as draft pages. You see each one in full and choose its
    team and audience, and nothing opens without your yes. A note that looks like it holds
    a token or key is held back, named only by file and line.
  - `update-after-incident` proposes fixes to the pages a postmortem touched.
  - `verify-page` walks an owner through re-verifying a page.
  - `check-source` compares a page with the link it names as its source of truth, such as a sheet or a
    ticket, and says whether they match. It lists the links first and opens none without your yes. It
    offers to correct the page, never the source, and never verifies.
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
- `node scripts/docsworth-session-start.mjs`, the session pointer, runs that same CLI's code (the one module it needs), in its
  own process too. With neither `DOCSWORTH_BIN` nor npx's copy here yet, it says nothing and
  never downloads. `node scripts/docsworth-file-edited.mjs`, after each edit Claude makes, does the same.

**What it reads.**
- The knowledge repository on disk, and its git history and status. The session pointer
  reads only its pages and config, and, when the config names a GitHub repository, whether a
  token is set, the way the server finds one (`gh auth token` reads it from `gh`'s store). It
  sends nothing.
- The hook on edits reads the same, and of the repository of the file Claude changed: the names of its files, its last 30 commits and its `origin`. It
  doesn't open the file, and sends nothing.

**What it writes on your machine.**
- Empty files in your temporary folder (`docsworth-edits-<user id>`), so that Claude is told of a file once. Their names are hashes of the session's id and the file's path,
  or the time and process id of a run that gave no answer.
- With a repository on GitHub, a note of what GitHub last said of you, under `$XDG_STATE_HOME/docsworth/`
  (`~/.local/state/docsworth/` by default), which only you can read: your login, the repository, the API's address, when GitHub was
  asked, and a hash of your token, never the token. When GitHub says no, an empty file named by its time, beside it. It's what lets a team have pages answered while GitHub is down, and it's kept whether or not yours does.
- In a folder with no GitHub repository, what the write tools change in it, and under its `.knowledge/`, the
  folder's history, the last verified text of a page whose change waits, and reports of problems.
- Nothing else, unless the repository's `.knowledge/config.yaml` turns logging on:
  - `audit_log` writes an audit log of tool calls beside that note;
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
  refuses to start and says to set the variable. It uses GitHub for five things:
  - to learn who you are and which teams you're in, so you see only pages your teams may
    read;
  - to read pages;
  - to open the pull requests the write tools make;
  - to record a verification or a report of a problem, each on a branch of its own;
  - to read those pull requests back (`check_pr`).
- **With Docsworth pro, run through `DOCSWORTH_BIN`,** the config's `audit_http` block can
  also send each audit event to your own collector, such as a SIEM or a log pipeline:
  - to the URL in the environment variable its `url_env` names, over HTTPS;
  - with a bearer token from the variable its `token_env` names, if that's set.

  The published package this plugin runs has no such sink.

- **`follow-runbook` runs commands a page gives,** with the tools and the access your session already has. It runs one that
  only looks, and asks you before one that changes something, unless you've told it to go on; before a delete it always asks. Claude Code's own permission prompts apply to both.

- **`check-source` opens links your pages name,** at most ten in a run, after it has listed them and you've
  said yes. Claude Code opens them with tools it already has, such as a web fetch or a connector of yours:
  the server never does.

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
  - **the sites whose links you let `check-source` open** receive that request from Claude Code;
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
