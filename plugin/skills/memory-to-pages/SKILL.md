---
name: memory-to-pages
description: Offer Claude Code's memory notes about this project (its project and reference notes, such as deploy traps, credentials setup, how to reach a database) to the team's knowledge base as draft pages, each opened as a draft pull request for its owning team only after the user says yes. Use when someone says "put my memory notes in the knowledge base", "turn what you've learned into runbooks", "share these notes with the team", or at the end of ops work that left memory notes behind.
---

# Memory notes to draft pages

Memory notes stay on one machine, with no owner and no review, and they go stale. A draft
page puts a note in front of the team that owns its subject, who review it, keep it
current, and can then cite it. **Nothing is opened without the user's yes, note by note,
and nothing is sent until they've seen it in full.**

## 1. List the notes worth a page

Run:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/docsworth.mjs" memory-notes "${CLAUDE_PROJECT_DIR}" --json
```

If you know your memory directory (the path your instructions give for your persistent
memory), add `--memory-dir "<that path>"`. The command only reads. Its JSON has:

- `offered`: the `project` and `reference` notes, each with a suggested `draft`: `title`,
  `description`, `body` and `reason`. `acl` is `null`, because a note doesn't say who may
  read it.
- `held`: notes left out, with `why`: one that looks like it holds a secret (named by line
  number), or one `draft_page` would refuse. Report them by file name and reason only.
  Never open, quote or paste a held note's text.
- `skipped`: `user` and `feedback` notes, which are about the person, not the work.

## 2. Pick the ones that are team knowledge

Keep notes that describe a system, a service or a procedure someone else on the team would
need: deploys, rollbacks, credentials setup, production access, a trap in a tool.

Leave out notes about this one person's workflow, a plan or status that will be stale next
week, or a single incident's story with no procedure in it. Say which you left out and why,
in a line each.

## 3. Check what the knowledge base already has

For each kept note, use the Docsworth `search` tool with the note's subject. If a page
already covers it, don't draft a second one. Offer a `propose_edit` to that page with what
the note adds, with the same care as a draft:

- `read` the page;
- tell the user its owner team and who may read it, from its `acl` (`internal` is everyone
  with access to the knowledge repository). The note may hold something read from a
  team-only page, and an edit can't change who reads the page it lands in. Whatever the
  `acl`, everyone who can read the repository can read the page's file, and on GitHub the
  PR;
- show the edit in full, exactly as it will be sent, and ask whether the note's content
  may go to that audience.

Open it only on their yes. If the audience is wrong for it, draft a page for the right team
instead (step 4).

## 4. Propose a page for each

- **Type:** `runbook` for a procedure, `service` for how a system is set up, `guide` for
  anything else.
- **Owner team:** the team whose subject it is, from the `owner_team` of related pages that
  `search` or `list` show. If it's unclear, ask.
- **Title:** rewrite the suggested one as a real title, such as "Deploy a commit Railway
  skipped". Lead with the words that name the page: its whole words up to 40 characters
  become the page's id (`rb-deploy-a-commit-railway-skipped`), which agents cite and a
  pointer in the memory note would name.
- **Body:** keep the note's facts, each said once, and open with what the page is for. Don't
  add steps or commands it doesn't have. For a
  runbook, use `## When to use`, `## Steps`, `## Checks` and `## Rollback`. Where the note
  says nothing for a section, write a `TODO(owner):` line.
- **Leave out what names a person, an account or a machine,** even where it isn't a secret:
  email addresses, account and Keychain entry names, IP addresses, a key's fingerprint or
  last characters, and service or environment ids. Where a step needs one, say where to find
  it if the note does ("the service id is in the Railway dashboard"), else write a
  `TODO(owner):` line. Leave out steps for reading a user's own data, such as their
  messages. The secret screen catches none of these. Tell the user what you left out of each
  page, so they can put back what it can't do without.
- **Who may read it (`acl`).** Ask, every time:
  - `internal` means everyone with access to the knowledge repository;
  - or name one of the user's teams.

  A note may hold something read from a team-only page in an earlier session, so never
  assume `internal`.

  Tell the user, too, that `acl` decides what Docsworth answers agents, not who can read the
  file: whichever they pick, everyone who can read the knowledge repository can read the
  page, and on GitHub its PR. What only some of them may read belongs in a repository of its
  own, not in this one.

## 5. Show every draft in full, then ask

For each proposed page, show the title, type, owner team, audience and the **whole body
exactly as it will be sent**. Then show a table of all of them, the edits from step 3, and
the held and left-out notes.

Ask which to open. Seeing the body is how the user catches a secret or a private detail
the screen missed, such as a token, a hostname, an email address, a customer name or a
personal path, so remove anything they point out. Open only what they say yes to.

Then ask, as a separate question, whether they vouch for each page they said yes to, as
written: is it true, and are they on its owner team? A page they vouch for opens verified, so
it's citable as soon as its PR is merged. Its PR's diff is the whole page, for whoever merges
it to read. A page they don't vouch for opens as a draft, which needs a second step after the
merge: someone on the team verifies it, in the web app. Never vouch for a page yourself, and
never assume a yes.

## 6. Open the drafts with `draft_page`

For each yes, call the Docsworth `draft_page` tool with:
- `type`, `title`, `owner_team`, `description` and `body`, as approved;
- `acl`, as the user chose;
- `verified: true`, only for a page the user vouched for in step 5;
- `reason`: the suggested `reason`, plus any `TODO(owner):` lines you left.

**One PR per team.** Pages with the same `owner_team`, `acl` and `verified` go in one PR. The
first opens it. Give each after it that PR's `pr_number`, from the first's answer, and the
page is added to it. A PR takes at most 20 files: past that, open another the same way.

**In a folder with no GitHub repository,** the knowledge base refuses `verified` and
`pr_number`: each page is written at once as a draft. In your report, tell the user to verify
them in the web app, or all at once from a terminal: `docsworth verify <path> <path> …`.

Don't use git or `gh`: the tool opens the PR from its own branch and never writes to the
default branch.

If it refuses because CODEOWNERS gives the directory to another team, tell the user, ask
which directory that team owns, and pass it as `dir`.

## 7. Report

List each PR's URL and the pages it adds, with each page's path, and say which open verified
(citable once merged) and which as drafts (verified after the merge, in the web app). Offer, as a separate question, to shorten each
memory note to a pointer at its page, so the two don't drift. Change no note unless the
user agrees.

Then give the user the line that names these pages for every session: `session_pages: [<id>,
<id>, …]` in the knowledge repo's `.knowledge/config.yaml`, merged with any ids already there.
Each session's pointer then tells the agent to `read` them by id, for teammates who never had the
notes. The tools can't change the config, so it's theirs to add in a PR of their own. A page is
named only once it's citable, so the drafts count once they're verified.
