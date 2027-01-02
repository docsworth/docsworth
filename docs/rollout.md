# Rolling out to an organization

How to put the Docsworth plugin in front of every engineer, using Claude Code's
managed settings. Settings keys and file paths are as documented at
<https://code.claude.com/docs/en/managed-settings>.

People who read and write pages in a browser, and use no agent, need none of this: one server of
yours serves the web app to everyone you invite ([Running a team server](../README.md#running-a-team-server)).

## 1. Publish the plugin where your engineers can reach it

The marketplace manifest lives at `.claude-plugin/marketplace.json` in Docsworth's repo,
`docsworth/docsworth`. Engineers, or managed settings, add it as a marketplace by GitHub repo. To
serve it from a fork of your own, name the fork instead in what follows.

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
    "docsworth": { "source": { "source": "github", "repo": "docsworth/docsworth" } }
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
- **Don't** add the tools that write to `permissions.allow`: `propose_edit`, `draft_page`,
  `verify` and `report_problem` (each as `mcp__…<tool>`). The first two open PRs, and so does
  verifying a draft. Verifying a canonical page and reporting a problem each write to a branch of their own,
  with no PR. The per-call prompt is part of the [security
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
- **To comment in the web app, or for `report_problem`:** *contents: write*. A comment is a commit on the `docsworth/comments`
  branch, with no PR. Anyone who can read the repository on GitHub can read it.
  `policy.tools.comment: { teams: [] }` turns both off.
  If a service builds every branch (a docs-site preview, say), leave `docsworth/comments` out of it.
- **For `check_pr`:** *pull requests: read*, beside the *contents: read* above (`repo`
  covers both). Without the first, it says which permission is missing. Without the
  second, it reports every PR as not found.
- **For `lint`'s team check:** `read:org`, on a token of a member of the org. In GitHub mode,
  lint asks GitHub whether each CODEOWNERS team exists, is visible and can write to the
  repo. Without such a token it warns once and passes, and `--offline` skips the check. On
  GitHub Enterprise, set `DOCSWORTH_GITHUB_API_URL` as well: lint runs on branches under
  review, so it sends no token to an API that only the config's `github.api_url` names.

**For a team on call,** decide now what happens when GitHub is down. By default nobody is answered, since GitHub says who may
read. With this in `.knowledge/config.yaml`, people GitHub has confirmed on their machine can still read `internal` pages, and nothing
else ([security model](security-model.md#while-github-cant-be-reached)):

```yaml
policy:
  github_unreachable: internal
```

- **Keep the runbooks you'd need `internal`.** A page kept to a team stays closed.
- **Have everyone on 0.10.1 or later first:** an older Docsworth refuses a config with this key.

## 4. Turn on the review loop

- **Branch protection on the knowledge repo:** require pull requests and code-owner
  review on the default branch. That's what makes "a human from the owning team approves
  every change" true.
  - **Not on GitHub's free plans for a private repo.** GitHub offers no branch protection
    or rulesets there, so nothing can require the owning team's review, and a pull request
    can merge without it. Docsworth's own checks still hold: lint, the citation gate, and
    writes only through pull requests. For the review requirement, use GitHub Team or
    Enterprise, or a public repo.
- **CI:** add `templates/github/knowledge.yml` and `templates/github/affected.yml` to `.github/workflows/`
  (`docsworth init --ci`). The first lints every PR and every push to the default branch, not only those that change a page: deleting a
  script breaks the page that links it. The second lists in each PR's summary the pages that describe what it changes, runbooks of
  changed alerts too, notes them on the PR's own files, and never fails it (`docsworth affected`). They run the
  published CLI, so not pro's commands: recompiling skills (`docsworth compile`) is pro's.
  The workflow gives lint no token, and its own token couldn't list the org's teams anyway,
  so there lint warns that it couldn't check them. To check them in CI too, set
  `GITHUB_TOKEN` on the lint step from a secret holding a member's token with `read:org`.
- **Alerts, in the CI of the repository that holds your alert rules:** check out the knowledge repo beside them, all of its branches
  (`fetch-depth: 0`, since verifications are on a branch of their own), and run
  `npx -y @docsworth/cli alerts rules/ --dir knowledge-repo --severity critical,page --fail`. It fails when an alert of those
  severities has no runbook, or one that agents can't cite (gone, overdue, a draft, deprecated, without an owner), when a file can't be
  read, and when there's no such alert to check. A Helm chart is rendered first:
  `helm template … | npx -y @docsworth/cli alerts - --dir knowledge-repo --fail`. A review date can pass with nothing changed, so
  run it on a schedule too, or leave out `--fail` on pull requests. The output names pages by their paths, restricted ones too, so
  the log should be readable only by people who may see those.
  On that repository's pull requests, `npx -y @docsworth/cli affected knowledge-repo --code . --repo <owner/name> --base "origin/$GITHUB_BASE_REF" --annotations`
  notes the runbook of each alert the pull request changes. It names only pages everyone can see. Check the rules' repository out with `fetch-depth: 0` too.
- **Weekly digest (Docsworth pro):** schedule `docsworth digest --send`, with `SLACK_WEBHOOK_URL` and optional
  per-team webhooks, from CI or cron. In CI, check out with `fetch-depth: 0`, or it can't list the pages that changed
  since they were verified. To list the pages whose `sources` changed, give it a `GITHUB_TOKEN` that can read those
  repositories: a workflow's own token reads only its own, and the digest then says how many weren't checked. The same checkout has the
  problems people reported (the branch `docsworth/comments`).
  **To tell a second team** where nobody has answered for a month, add `digest.backup: { team: platform, after_days: 30 }` to the config. Print a digest first (without `--send`) to see what it would be told.

## 5. Check it landed

On an engineer's machine:

1. Run `/status` in Claude Code. The `Setting sources` line should name the managed
   source.
2. Run `/plugin` and confirm `docsworth` is enabled.
3. Ask "which runbooks are overdue for the platform team?". The answer should come from
   the `stale` tool.
