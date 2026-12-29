# Rolling out to an organization

How to put the Docsworth plugin in front of every engineer, using Claude Code's
managed settings. Settings keys and file paths are as documented at
<https://code.claude.com/docs/en/managed-settings>.

## 1. Publish the plugin where your engineers can reach it

The marketplace manifest lives at `.claude-plugin/marketplace.json` in the Docsworth repo
(or your fork). Engineers, or managed settings, add it as a marketplace by GitHub repo.

## 2. Deploy managed settings

Put this in `managed-settings.json` in the system directory, or as a drop-in under
`managed-settings.d/` next to it:

| OS | Directory |
| --- | --- |
| macOS | `/Library/Application Support/ClaudeCode/` |
| Linux and WSL | `/etc/claude-code/` |
| Windows | `C:\Program Files\ClaudeCode\` |

Server-managed settings from the claude.ai admin console carry the same keys.

```json
{
  "extraKnownMarketplaces": {
    "docsworth": { "source": { "source": "github", "repo": "<org>/agent-kb" } }
  },
  "enabledPlugins": {
    "docsworth@docsworth": true
  },
  "env": {
    "DOCSWORTH_KNOWLEDGE_DIR": "~/src/knowledge"
  }
}
```

- `DOCSWORTH_KNOWLEDGE_DIR` points the MCP server at each engineer's clone of the knowledge
  repo. If engineers keep it elsewhere, leave this out and have them set it in
  `~/.claude/settings.json`.
- To stop engineers adding other marketplaces, add `strictKnownMarketplaces`, an
  allowlist that only managed settings can set.
- **Don't** add `mcp__…propose_edit` or `mcp__…verify` to `permissions.allow`. Both
  tools open PRs, and the per-call prompt is part of the [security
  model](security-model.md).

## 3. Give engineers a token with the right scopes

The server uses each engineer's own GitHub identity: `GITHUB_TOKEN`, then `GH_TOKEN`,
then `gh auth token`. An engineer whose `gh` holds a second account (a personal one, say)
should pin the work account in the knowledge repo, `git config docsworth.githubUser <login>`,
so switching `gh` elsewhere doesn't change who Docsworth acts as. On GitHub Enterprise Server, also set `DOCSWORTH_GITHUB_API_URL` to
the config's `github.api_url`, in the managed settings' `env` or each engineer's shell.
Docsworth sends a token only there or to github.com's API: the config may come from a
branch under review, so it can't choose where a token goes, and a config that names
another API without the variable stops the server.

- **Read-only use:** `repo` (or fine-grained *contents: read*) on the knowledge repo,
  plus `read:org` so team ACLs work.
- **For `propose_edit` and `verify`:** also *contents: write* and *pull requests: write*.
  Verifying a canonical page needs only *contents: write*: it writes a record on the
  `docsworth/verifications` branch, and opens no PR.
- **To comment in the web app:** *contents: write*. A comment is a commit on the `docsworth/comments`
  branch, with no PR. Anyone who can read the repository on GitHub can read it.
  `policy.tools.comment: { teams: [] }` turns comments off.
  If a service builds every branch (a docs-site preview, say), leave `docsworth/comments` out of it.
- **For `check_pr`:** *pull requests: read*, beside the *contents: read* above (`repo`
  covers both). Without the first, it says which permission is missing. Without the
  second, it reports every PR as not found.
- **For `lint`'s team check:** `read:org`, on a token of a member of the org. In GitHub mode,
  lint asks GitHub whether each CODEOWNERS team exists, is visible and can write to the
  repo. Without such a token it warns once and passes, and `--offline` skips the check. On
  GitHub Enterprise, set `DOCSWORTH_GITHUB_API_URL` as well: lint runs on branches under
  review, so it sends no token to an API that only the config's `github.api_url` names.

## 4. Turn on the review loop

- **Branch protection on the knowledge repo:** require pull requests and code-owner
  review on the default branch. That's what makes "a human from the owning team approves
  every change" true.
  - **Not on GitHub's free plans for a private repo.** GitHub offers no branch protection
    or rulesets there, so nothing can require the owning team's review, and a pull request
    can merge without it. Docsworth's own checks still hold: lint, the citation gate, and
    writes only through pull requests. For the review requirement, use GitHub Team or
    Enterprise, or a public repo.
- **CI:** add `templates/github/knowledge.yml` as `.github/workflows/knowledge.yml`
  (`docsworth init --ci`). It lints every PR and every push to the default branch. It runs the
  published CLI, so not pro's commands: recompiling skills (`docsworth compile`) is pro's.
  The workflow gives lint no token, and its own token couldn't list the org's teams anyway,
  so there lint warns that it couldn't check them. To check them in CI too, set
  `GITHUB_TOKEN` on the lint step from a secret holding a member's token with `read:org`.
- **Weekly digest (Docsworth pro):** schedule `docsworth digest --send`, with `SLACK_WEBHOOK_URL` and optional
  per-team webhooks, from CI or cron. In CI, check out with `fetch-depth: 0`, or it can't list the pages that changed
  since they were verified. To list the pages whose `sources` changed, give it a `GITHUB_TOKEN` that can read those
  repositories: a workflow's own token reads only its own, and the digest then says how many weren't checked.

## 5. Check it landed

On an engineer's machine:

1. Run `/status` in Claude Code. The `Setting sources` line should name the managed
   source.
2. Run `/plugin` and confirm `docsworth` is enabled.
3. Ask "which runbooks are overdue for the platform team?". The answer should come from
   the `stale` tool.
