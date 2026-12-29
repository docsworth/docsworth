# Docsworth format spec

**Format version:** 1 · **License:** Apache-2.0

This is the public contract between a knowledge repo and the tools that read it:
`docsworth lint`, the MCP server, the skills compiler and the mirror. A repo that follows it
can be linted, served to agents and compiled into skills by any implementation.

## Repo layout

```
knowledge/
  index.md                     # root map; agents read this first (required)
  glossary.md                  # acronyms and codenames (recommended)
  services/<name>/index.md     # type: service
  runbooks/<slug>.md           # type: runbook
  decisions/ADR-0001-<slug>.md # type: adr
  onboarding/<role>.md         # type: guide
  <anything>/…                 # any type; only the three directories above constrain it
.knowledge/config.yaml         # org, repo, SLA window, mirror sources
.knowledge/templates/<name>.md # the team's own page templates (optional)
.knowledge/git/                # local mode outside git: the folder's history (Docsworth's; gitignored)
.knowledge/comments/<id>.json  # local mode: people's comments on a page (gitignored)
.knowledge/write.lock          # held while Docsworth changes the folder (gitignored)
CODEOWNERS                     # or .github/CODEOWNERS or docs/CODEOWNERS
```

Every `.md` file under the knowledge root is a page, and every page has frontmatter.
Inside the knowledge root, a directory whose name starts with a dot (an editor's
`.obsidian/`, say) is skipped, with everything in it: its files are neither pages nor lint
errors. The knowledge root itself is read whatever its name, and a file whose name starts
with a dot is a page like any other.

A page's body is CommonMark, with GitHub's tables, task lists (`- [ ]`, `- [x]`),
strikethrough (`~~old~~`), bare URLs as links, alerts (`> [!NOTE]`, `TIP`, `IMPORTANT`,
`WARNING`, `CAUTION`) and collapsible sections: `<details>` (or `<details open>`) and
`<summary>`, each tag alone or together in blocks of their own, with a blank line before the
Markdown inside. A summary is plain text. A `<br>` within a line breaks it, in a table's cell too.
Any other raw HTML isn't shown, only the text in it.
The web app draws a `mermaid` code block as its diagram, with the source under it, where each of
the diagram's labels stands in the block as written (a `<br>` may break one, unless it could name a
page: a `.md` file or a URL), or is one of Mermaid's few own, such as a pie's `25%`; otherwise the block stays code, as it does for agents and lint. So does a kind of
diagram that adds words of its own, such as C4 or a requirement diagram. It also shows Docusaurus's
admonitions (`:::tip` … `:::`, and its other eight types) as boxes; to everything else,
GitHub, lint and agents included, they're the paragraphs CommonMark reads. Its headings get
the ids Docusaurus gives them, an explicit `{#id}` included (taken off the heading's text), so
a link to `page.md#section` lands on that section.

## History without git

A page's history (its versions, when each page last changed, files a page names that are gone)
comes from git. A folder in a git checkout uses the checkout's commits. In local mode (no
`github.repo`), a folder in no git repository at all keeps its own: a git directory at
`.knowledge/git`, which Docsworth makes on the first history read, used with the folder as its
work tree. A folder in a repository with no commit yet, or one git refuses to read, has no
history until it has one: Docsworth never writes into a repository's working tree. It needs git 2.32 or later; without it, the history views say
so and everything else works.

- **What a version is.** Before each history read, Docsworth records what changed under the
  knowledge root, and `.knowledge/config.yaml`, as one version by `edited outside Docsworth`. Once
  the store exists, so does `docsworth mcp` when it starts, and `docsworth serve` after it
  sees a change. Files are kept as the bytes on disk. Links are left out, as the loader leaves
  them out, and so are attachments over 5 MiB, which the page's history names. A page is kept
  whatever its size. Only the knowledge root is kept, so in a folder outside git the files a page
  names that are gone are those under it.
- **When it falls behind.** A write that didn't finish (its lock left behind), or a snapshot that
  failed (a read-only folder, a page over 64 MiB, or a page git won't keep under its name, such as
  one under `git~1/`), leaves history at its last snapshot, and the page's history says so. The server's
  log says why. No snapshot ever leaves a page out.
- **What it isn't.** Nothing in it is ever checked out, committed to the folder's own git, or
  pushed. A folder that gains a checkout with a commit reads that checkout's history from then
  on, and the store is left as it is. `.knowledge/.gitignore` names it, so the checkout doesn't
  take it in: its lines are read as git reads them, and added again after any `!` line that
  could take them back.
- **What Docsworth refuses to use.** A store that is a link, holds a `commondir`, `logs`,
  alternates or a link where git writes, or has config Docsworth didn't write, is refused, and
  the history views say why. Remove it (`rm -rf .knowledge/git`) to start again: the history
  begins anew from the files as they are.

**The folder's lock.** Whatever changes the folder (a snapshot, or a write in local mode) holds
`.knowledge/write.lock`. A second one waits up to 5 s, then refuses. The lock is never taken
over: a process killed while holding it leaves it, and the next one says so. Check the folder's
pages, then run `docsworth unlock [dir]`, which removes it only once the process that held it is
gone (`--force` for a lock from another computer, one it can't read, or one whose process number
another program has taken since). Only a write at work is waited for: any other lock is said at
once.

## Local mode

With no `github.repo`, the knowledge repo is a folder on one person's machine, and its writes
land there.

- **Who.** The local person: whoever runs `docsworth mcp`, `docsworth serve` or the CLI on the
  folder. Their name is `name` in their own `$XDG_CONFIG_HOME/docsworth/local.yaml` (else
  `~/.config/docsworth/local.yaml`), else git's `user.name`, else the OS user. Their teams are
  the ones that file gives the folder, matched by its real path:

  ```yaml
  name: Luke                     # optional
  repos:
    - path: /srv/kb              # absolute
      teams: [payments, platform]
  ```

  The file is the person's, never the folder's, so a folder someone sent can't grant itself
  teams. A file that doesn't parse, or a team that isn't a slug, names the file and line, and
  the server doesn't start. With no file, there's no name and no teams.
- **What they see.** `internal` pages, and pages whose `acl` is one of their teams, as in
  GitHub mode. The teams are the person's claim about themselves: they can read the folder's
  files anyway. What they decide is which pages agents and the web app are shown.
- **Writes.** `propose_edit` and `draft_page` change the folder at once, after every check they
  make in GitHub mode, with the same refusals; where those say "on main", local mode says "on
  disk". The answer is `{ applied: true, id, path, status, history }`, with `history` the
  folder's history's commit after the write (null without one). There are no pull requests:
  `pr_number` is refused, `draft` is ignored, and `draft_page`'s `verified` is refused. A move doesn't carry an attachment over 5 MiB
  (one put there outside Docsworth), which a write never reads: move such a page by hand.
- **A changed page is a draft.** A write that changes a canonical page's text or frontmatter, or
  attaches a file to it, also sets `status: draft`, so its change isn't cited until a person on
  its owning team verifies it. A move that changes only the path keeps the status. No write but
  verify makes a page canonical.
- **Its verified version is kept meanwhile.** The same write keeps the bytes it read, the version
  a person verified, at `.knowledge/verified/<id>.md`, and agents' `search`, `read`, `list` and
  `stale` answer from that copy while the page's file is a draft: it's cited as any canonical page
  is, by its own review date, and marked `pending: true` (`read` with `include_stale` adds the
  draft's text as `draft_content` and, as `draft_frontmatter`, what it sets of `title`, `type`,
  `review_every` and `description`, `null` for one it removes: only those that differ, as the reader
  is shown them). The answer to the write says so in `note`. A copy is used only
  while the page's file says `draft` and the copy is `canonical` with the page's `id`,
  `owner_team` and `acl`; otherwise the page answers as its file does. The web app shows the file,
  marked as changed since the version agents cite, and the change between the two.
  Over a change that waits, an agent's `propose_edit` takes a whole new `body` only when the file's
  text as it is now (`draft_content`) is what its session was last given, and no `content`, which
  would replace frontmatter `read` doesn't show in full: a text written from the verified version would drop
  the change. (One waits while the file is a draft with a copy kept, used or not.) The refusal
  (`invalid`) says to `read` with `include_stale`, or, where the policy denies that, to use `append` or
  `edits` or ask a person. Those two keep the rest of the page, and are taken as before.
  A move rewrites copies' links as it does pages'. An id too long for a file name (`<id>.md` over
  255 bytes) can't have a copy, so such a change is refused. An agent's retire
  (`status: deprecated`) keeps no copy: the page is out of citation at once. In a checkout the
  copy is the folder's to commit with the draft; `docsworth lint` warns of one no page is
  answered from.
- **Verify is a person's.** In the web app, or with `docsworth verify`. An agent's `verify` (on
  `docsworth mcp`) writes nothing: after the refusals a person's would get, it answers `{ id, path,
  verified: false, needs_person: true, url, command, message }` for the agent to pass on. `url` is
  the page in the web app, given only when the login service's registry has the folder and isn't
  in team mode; `command` is the `docsworth verify` for the person's terminal. In the web app it needs the page's owning team among the person's
  teams, and the version of the page they were shown, its file and its attachments: one changed
  since is refused, so a change an agent saved meanwhile can't be made canonical unseen. It writes what `docsworth verify` writes:
  `status: canonical`, `last_verified` today, and the sources' pins, and removes the page's
  verified copy in the same write. `docsworth verify` removes it too, and prints a line for each
  waiting change it accepts without showing it.
- **So is Discard,** in the web app only: for the page's owning team, at the versions they were
  shown (the page's file and attachments, as verify takes them, and its verified copy), it writes
  the copy back over the page, which is canonical again as last verified, and removes the copy, in
  one write. Files the change attached stay in the page's `.assets/`.
- **Comments** are kept in `.knowledge/comments/` ([Comments](#comments)), by the person's name.
  They're never in the folder's history or a commit, so a comment deleted there is gone for good.
- **In a git checkout,** writes change the work tree and nothing else: nothing is staged,
  committed or pushed. History is the checkout's.

## Frontmatter

At most 16 KB of YAML between the `---` lines; a page over that is reported by lint and
not served (frontmatter runs to a few hundred bytes, and YAML parsing slows past linear
on hostile input).

```yaml
---
title: Deploying to production
id: rb-deploy-prod            # required, stable, unique; lowercase letters, digits, dashes
type: runbook                 # required: runbook | adr | service | guide | policy
status: canonical             # required: canonical | draft | deprecated
owner_team: platform          # required: team slug; CODEOWNERS must assign @<org>/platform
last_verified: 2026-10-15     # required: YYYY-MM-DD, a real calendar date
review_every: 90d             # required: <n>d | <n>w | <n>m | <n>y
supersedes: [rb-deploy-legacy] # optional: ids this page replaces
applies_to: [service:payments] # optional: free-form tags, matched exactly by search filters
acl: internal                 # optional, default internal; or a team slug
description: One sentence.    # optional; used in search and compiled skills
sources:                      # optional: the files the page describes (see Sources)
  - repo: acme/payments
    path: docs/deploy.md
    commit: 3de4f7e9c0a1b2c3d4e5f60718293a4b5c6d7e8f
---
```

Unknown fields produce a lint warning, never an error, unless the config lists them in
`frontmatter.extra_fields`: keys a site generator keeps there, such as Docusaurus's
`sidebar_position`.

## Links

Lint reads a page's links as CommonMark reads them. A `[x](y)` in code (a fenced or
indented block, or a code span) or in HTML is no link. A reference link counts through its
definition, and a definition no link uses is invisible.

A relative link must resolve inside the repo. Under the knowledge root it must name a page
(`.md`) or an attachment (a file with an extension, such as `diagram.png`). A link to a
directory, or to a file with no extension, is an error: it names no page, and a route like
Docusaurus's `/guides/setup` reads as one. Link the page itself (`guides/setup.md`).

A root-relative link to an attachment (`/img/x.png`) that names no file of the repo's
resolves in the directories `static_dirs` lists, as a docs site serves them (Docusaurus's
`static/`). A page never does: pages are under the knowledge root.

A root-relative link (`/docs`) is an error too when it names a directory or a file with no
extension outside the knowledge root, and, read from the knowledge root as a docs site
serves it (with or without a leading `docs/`, a number prefix, or a page's own `slug` or `id`),
also names a page. The repo's file and the page both answer to it. Link the one you mean,
with its extension.

## Ownership

- CODEOWNERS uses GitHub's semantics: the last matching rule wins. It supports anchored,
  `*`, `**` and trailing-slash patterns, and `docs/*` matches direct children only.
- The winning rule for a page's path must name **exactly one owner**, and that owner
  must be a **team of the configured org** (`@<org>/<team>`). Individual owners (`@alice`,
  emails), several owners, foreign-org teams and owner-less rules are all lint errors.
  Individual ownership is banned deliberately: people change teams, and teams don't.
- `owner_team` must equal that team's slug.

## Review SLA

Dates are date-only and compared as UTC calendar dates. The due date is
`last_verified + review_every`, where `last_verified` is the newer of the page's own and a
[verification record](#verification-records) that counts for it:

- `d` and `w` add fixed days.
- `m` and `y` add calendar months or years, clamped to the end of the month
  (2026-01-31 + 1m = 2026-02-28).

States are evaluated in this order:

| State | Condition |
| --- | --- |
| `unverified` | `last_verified` or `review_every` missing or invalid (this is also a lint error) |
| `overdue` | today is after the due date (a lint warning on canonical pages) |
| `due_soon` | at most `sla.due_soon_days` (default 14) days until due |
| `fresh` | otherwise |

The due date itself is still within SLA.

## Citation gate

A page is **citable** when all three hold:

1. `status: canonical`.
2. Its SLA state is `fresh` or `due_soon`.
3. Its ownership resolves as above.

The gate is fixed by this spec; configuration cannot widen it.

- **`search`:** returns only citable pages. Matching pages that aren't citable are
  listed separately as `excluded`, each with a reason such as "past review date (due
  2026-10-30), owned by platform". Agents can then say what was excluded instead of
  silently missing it.
- **`read`:** returns any visible page's metadata, with `citable`, `flags` and
  `gate_reason`, and its text in `content`. A page that isn't citable comes back without
  `content`, with a `note` saying its text was left out and to name the owning team
  instead, unless the agent passes `include_stale: true`, which is for updating the page.
  `policy.include_stale: denied` leaves the text out even then.

## Verification records

Verifying a canonical page (the MCP `verify` tool, or Verify in the web app) writes a
**record**, not a pull request: who verified it, for which team, on which day, at which commit
of the default branch. A reader takes the newer of the page's `last_verified` and its record.

- **Where.** On the branch `docsworth/verifications`, one file per page: `pages/<id>.json`, the
  page's latest record. The branch's history is the record of every verification. It shares no
  history with the default branch, which is never written: Docsworth refuses where the config
  or GitHub names `docsworth/verifications` the default branch.
- **The file:**

  ```json
  {
    "format": 1,
    "id": "rb-deploy-prod",
    "path": "knowledge/runbooks/deploy-production.md",
    "verified": "2026-12-13",
    "by": "alice",
    "team": "platform",
    "commit": "3de4f7e9c0a1b2c3…",
    "sources": [{ "repo": "acme/payments", "path": "docs/deploy.md", "from": "9a1b…", "to": "4c2d…" }]
  }
  ```

  `verified` is a UTC date, `by` the GitHub login that verified it, `team` the page's
  `owner_team` then, `commit` the default branch's head it read the page at (all 40 or 64 hex),
  and `sources` the source pins it moved (below), when it moved any. No other field, at most
  64 KB.
- **It covers the text that was read.** Docsworth writes a record only where the page at `commit`
  is, byte for byte, the version the caller read: the `version` they send (`ui_page`'s, which the
  web app sends), else the text their session was last given: an agent's `read` gives no version to
  send, so the server remembers which one it answered from, and over stdio takes no `version`. A
  `read` that left the text out doesn't count, nor one made after `verify` was called, and without a
  `version` taken, a session that has read none of the page can't verify it. Otherwise `verify` is
  refused and writes nothing, and the refusal says what to do: read the page (again), update the
  checkout first, or verify it in the web app where the policy keeps its text from agents. A
  checkout that git gave Windows line endings counts as the file it came from. A default branch that
  moved for other files changes nothing. A change merged *after* a verification keeps its date, and the
  page [says it changed](#changed-since-it-was-verified): the record's `commit` says which text was
  verified. Before 0.9 `verify` compared only the page's `id`,
  `owner_team`, `acl` and `status`, so an older record may name a commit whose text its verifier
  hadn't read.
- **A record counts** when the page is canonical, the record is its own (same `id`, at its own
  file), names the team that owns the page as the page states it, and is dated no later than
  today. Then the page's review date is the record's, if that's no older than `last_verified`.
  Anything else counts for nothing: a record that doesn't parse, has a field missing, extra or
  malformed, names another team (a non-owner, or a page that has changed hands since), or is
  dated after today. A record never makes a page canonical: verifying a draft still opens a PR.
- **Sources.** A record moves a source's pin as a verify PR would: a source whose `repo`,
  `path` and `commit` are a pin's `repo`, `path` and `from` reads as pinned at its `to`. `from`
  is the commit the page's file names, so a later verify carries an earlier record's pin on.
- **Readers read the clone,** never the network: the remote-tracking ref
  `refs/remotes/<remote>/docsworth/verifications` of the remote whose URL names `github.repo`,
  resolved once per load to one commit. `git pull` and `git fetch` bring it, as they bring every
  branch. The server that wrote a record counts it at once, and fetches the branch behind its
  answer. A clone without the ref reads no records, a partial clone whose git would fetch what it
  lacks among them: its pages are as their files say. CI that runs `docsworth lint`, `stale` or
  `compile --check` on a single-branch checkout sees no records unless it fetches the branch into
  that ref, which such a clone's refspec doesn't do by itself:

  ```sh
  git fetch origin +refs/heads/docsworth/verifications:refs/remotes/origin/docsworth/verifications
  ```
- **Readers before 0.8** don't read records: to them, a page verified by one is as overdue as
  its file says.

## Replaced pages

`supersedes` lists the pages a page replaces. The replaced page needn't say anything: Docsworth reads the list
from its side too. A new page can say what it replaces as it's written (`draft_page`'s `supersedes`, and **Replaces**
under the web app's Capture). A page's details in the web app name the pages it replaces.

- **What agents are told.** `read` gives a replaced page `superseded_by`, the ids of the pages that replace it, and
  so does `search`, on a result and on a page in `excluded`. `note` says to read those first. A page that nothing
  replaces has no such field, nor does a page in the web app.
- **Which pages count.** A `canonical` page that lists the id, past its review date or not. A draft hasn't replaced
  anything yet. A deprecated one doesn't count, but leads on: where B replaced A, and C replaced B, a retired B
  leaves A `superseded_by: [C]`. In a folder without GitHub, a page with a change waiting counts as its verified
  version says.
- **It isn't a gate.** A replaced page that is still `canonical` can still be cited. Set `status: deprecated` on it,
  and agents are given where to go instead of its text.
- **`lint` warns** of a canonical page that another replaces (`superseded-canonical`), at the replaced page.
- **Only what the reader can see.** A replacement they can't see isn't named, counted or hinted at, nor is one that's
  reached only through such a page.

## Changed since it was verified

On GitHub, a change merged to a canonical page leaves its verified date as it was. The page stays citable, and
says that its text changed since: nobody has confirmed the page as it is now. Its owners clear that by
verifying it.

- **What shows.** `read`, `search` and `list` give the page `changed_since_verified: true`; without a change
  there is no such field. `read` and `search` say in `note` that it may still be cited, and to say that it
  changed. `stale` lists the page after the ones that can't be cited, with `reason: "changed"`, as do
  `docsworth stale`, the web app's overview and the digest. `citable`, `flags` and `due` don't change.
- **Which pages.** A citable page whose text, everything below the frontmatter, isn't what it was when it was
  verified:
  - by a record: the text at the record's `commit` and `path`;
  - by its own `last_verified`: the text as of the commit on the default branch that gave the page that date.
    Going back through its versions while they have the date it has now, that's the oldest canonical one.
    A version whose frontmatter was broken is looked past.
- **What isn't a change:** the frontmatter alone; line endings; moving the page, which is followed by its `id`;
  and the relative links a move rewrites, in the page and in the pages that link to it, as long as each still
  leads to the same page (by its `id`) or the same attachment of it. A link to another page, section or site is
  a change.
- **Where it can't be told, nothing is said,** and `docsworth stale` counts those pages on stderr. The folder
  must be the top of a full clone: not shallow (in CI, `fetch-depth: 0`), nor a partial clone whose git would
  fetch. A page no commit has at its path yet can't be told. A record's commit
  must be in the checkout's history; where it isn't, the checkout is behind it. An old version over 1 MB isn't
  read, nor can a rewritten link be told of where the page it led to had no readable id then. And the page must have been for everyone, or for the audience it has now, when it was verified: what
  it said to another team isn't compared for today's readers.
- **What it can't see.** Everything one merge brings counts as one change: where the merge that brings a page's
  date also brings a later edit of it, the edit reads as verified. (Merged by rebase, a pull request is its
  commits, and the later one a change.) So does everything merged into a branch of
  your own: the default branch checked out is what tells best. On a day a page was verified twice, once by its
  own date, the first one counts. A page deleted and put back, moved in two commits or from outside the knowledge
  root, or given another id counts from when it came. A new title, description or image isn't a change of the
  text, nor is a link to a path that another page has since taken. A skill compiled from the page doesn't say it.
- **In local mode there's none.** A change made through Docsworth makes the page a draft marked `pending`, and
  agents are given the version last verified.

## Comments

People comment under a page in the web app, on the page or on words of it: write, reply, edit, delete,
resolve and reopen. No
agent tool writes or returns a comment, and none is part of a page, so `read`, `search`, `lint`, the
compiled skills and the digest are the same with comments as without.

- **Where.** On the branch `docsworth/comments`, one file per page: `pages/<id>.json`. It shares no
  history with the default branch, which is never written: Docsworth refuses where the config or
  GitHub names `docsworth/comments` the default branch. In local mode the same file is
  `.knowledge/comments/<id>.json`, in a directory whose own `.gitignore` leaves it out of every commit.
- **The file:**

  ```json
  {
    "format": 1,
    "id": "rb-deploy-prod",
    "comments": [
      {
        "id": "5d2c8e0f1a7b3c94",
        "by": { "login": "alice", "id": 1001 },
        "at": "2026-12-23T10:04:00.000Z",
        "acl": "internal",
        "text": "Is the soak still 30 minutes? See [the rollback](rollback-deploy.md).",
        "names": [{ "id": "rb-rollback-deploy", "acl": "internal" }],
        "on": {
          "version": "8c1f0a4be7d2935f6e80c1b2a3d4e5f607182930",
          "exact": "Soak for 30 minutes",
          "before": "5% of traffic, then 25%. Step 3 ",
          "after": " and watch the error rate. Step "
        },
        "resolved": [{ "by": { "login": "bob", "id": 1002 }, "at": "2026-12-23T11:30:00.000Z", "acl": "internal" }]
      },
      { "id": "0b6f4d2a9c8e1735", "reply_to": "5d2c8e0f1a7b3c94", "by": { "login": "bob", "id": 1002 }, "at": "2026-12-23T11:29:00.000Z", "acl": "internal", "text": "45 now." }
    ]
  }
  ```

  - `id` is 16 hex, unique in the file. `reply_to` names a thread's first comment: replies are one
    level deep.
  - `by` is a GitHub login and the account's numeric id, since a login can pass to someone else; in
    local mode it's `{ "name": … }`. `at` and `edited` are UTC times.
  - `acl` is the page's audience when the comment was written, and `names` the pages its text linked
    or named then, each with its audience then (the repository's own pages; not mirrored ones).
  - `resolved`, on a first comment, holds each audience's last resolve or reopen (`"reopened": true`).
    A reply newer than it opens the thread again.
  - `deleted: true` marks a first comment taken back that has replies: its `text` is empty. Any other
    deleted comment leaves the file.
  - `on`, on a first comment, is the words of the page it's on: `exact`, up to 300 characters; `before`
    and `after`, the 32 either side (fewer only at the page's start or end); and `version`, the hash git
    gives the page's file as it was then. All four are what the server read in the page as the commenter
    was shown it, a run of spaces and line breaks as one space, never what the browser sent.
  - A file that isn't this shape, has a field this version doesn't know, or is over 512 KB or 1,000
    comments isn't read or written over, and the page says so.
- **Limits.** A comment is at most 4,000 characters, and a page's file 256 KB and 1,000 comments: past
  that it takes no more text, though threads can still be resolved (up to 480 KB), and comments deleted.
- **On words of the page.** They're looked for each time the page is shown, in what that reader is shown
  of it. Spacing is ignored; everything else must be the same, and whole words and numbers stay whole
  ("5%" isn't in "15%"). In more than one place, the one with all of `before` and `after` around it is
  meant, if there's just one. In a single place, that's it, whatever is around it. Otherwise the comment
  reads "On text that isn't on the page now", with a link to the page as it was where its history lists
  that `version`. Nothing near enough is taken: it could put a comment on another step of a runbook. A
  reply is where its thread is, and an edit doesn't move it.
- **Text** is the page body's Markdown, its links read from the page's own place. The web app shows an
  image as a link, and draws no diagram.
- **Naming someone.** `@` and a login in the text, in any case: letters, digits, `-` and `_`, starting with a
  letter or digit, at most 100, and all of them: `@bob-` names `bob-`. Not in code, a link or HTML, not right
  after a letter, digit, `_`, `/` or another `@` (so not `sam@example.com`), and not right before any other
  letter or digit, `/`, `@`, or a dot and a letter or digit (`@acme/platform`, `@example.com`). Nothing is stored
  beside the text, and a team can't be named. The web app lists for each person the comments that name them
  or answer them, for up to 30 days after the thread is resolved, and those in open threads on their teams'
  pages; nothing is emailed or sent.
- **Who may write.** Anyone who can see the page and push to the repository, where `policy.writes` and
  `policy.tools.comment` allow it; in local mode, the folder's person. Its author edits a comment, and
  its author or anyone on the page's owning team deletes it. Anyone who may comment resolves and
  reopens.
- **Who sees one.** Whoever can see the page, and could have when the comment was written: a comment
  made while a page was a team's stays with that team if the page opens to everyone. One that names a
  page the reader can't see, or couldn't when it was written, reads "This comment names a page you
  can't see". A comment follows its page's id through a move, and is out of reach once the page is deleted.
- **Readers read the clone,** as for verification records, from
  `refs/remotes/<remote>/docsworth/comments`. Opening a page in the web app fetches the branch in the
  background, at most once a minute.
- **Taking a comment's text out of git history.** Deleting a comment on GitHub leaves its text in the
  branch's history. If it was a secret, change the secret first. Then someone who may force-push
  replaces the branch with one commit of what's there now, from any clone. If someone comments in
  between, the second command is refused; run both again:

  ```sh
  git fetch origin docsworth/comments
  ```

  ```sh
  git push origin --force-with-lease=docsworth/comments:$(git rev-parse FETCH_HEAD) "$(git commit-tree 'FETCH_HEAD^{tree}' -m 'Comments, without their history'):refs/heads/docsworth/comments"
  ```

  No branch reaches the old text then, and every server drops it at its next fetch. GitHub still shows
  the old commit to someone who has its hash, until GitHub Support removes it.

## Sources

`sources` names the files a page describes, in other GitHub repositories, each with the
commit the page was last verified against:

```yaml
sources:
  - repo: acme/payments          # owner/name, on the GitHub the config names
    path: docs/deploy.md         # a regular file, from the repository's top
    commit: 3de4f7e9c0a1b2c3…    # the full commit id: 40 or 64 lowercase hex characters
```

- **The rules.** At most 20 entries, and no file twice. `path` is `/`-separated, with no
  empty, `.` or `..` segment, and no backslash or control character. A commit YAML would
  read as a number is quoted.
- **Not the knowledge repo itself.** A page naming its own file would be changed by every
  verify, and one naming another page could show that page to someone who can't see it.
  It's refused by name, and, where GitHub is read, by the repository's id, which a rename
  keeps.
- **A malformed `sources` is a lint error** (`sources`). The page is still served: sources
  never decide what is served or cited.

**`docsworth stale`** reads each source on GitHub with your token (`GITHUB_TOKEN`,
`GH_TOKEN` or `gh auth login`), and lists a page whose source changed since its commit,
with a link to the change. A source has changed when the file on the repository's default
branch:
- has other content (a change of mode alone isn't a change);
- is gone;
- or is no longer a regular file.

A source it can't read is reported on stderr as not checked, with why, never as unchanged:
- a repository the token can't see;
- a commit or file that isn't there;
- a symbolic link or directory at the commit;
- GitHub not answering;
- the run's request budget (1,000) spent.

Deprecated pages are left out, as from the rest of `stale`. Sources are read as GitHub has
them now, whatever `--as-of` says.

**What changed in a file.** The link opens GitHub's comparison of the whole repository. For the one file:
- `docsworth stale --diff` prints its changed lines under it, at most 200 a file, and with `--json` gives them as the source's
  `diff`. They're the file's own text: escape them before printing them anywhere else.
- In the web app, "Show what changed" beside a changed source opens them above the page.
- A file over 256 KB, one that isn't UTF-8 text, or one where only the line endings changed isn't shown, and why is said. One
  GitHub wouldn't give is still reported as changed.

**Agents.** On GitHub and a team server, `read` of a citable page checks its sources with the reader's own access:
- `source_changed: true` where one has changed, `source_unchecked: true` where none is known to have and one couldn't be
  checked, and neither where all are as they were. `note` says what it means, and that the page may still be cited.
- It doesn't say which file, and `citable`, `flags` and `due` don't change. `search` and `list` say nothing of sources.
- It waits 5 seconds at most for GitHub, then says `source_unchecked`. A repository's newest commit is kept for five minutes.
- A folder with no `github.repo` reads nothing on GitHub, so there a page that names sources is `source_unchecked`.

**The weekly digest** (pro) lists the same pages for each owning team, and says how many sources
weren't checked. It names a source, with the link to its change, only when it's printed or posted to the team's own
channel. In a shared channel the page is listed with how many of its sources changed. A page that the channel's reader can't see
is only counted: in a shared channel, one with an `acl` other than `internal`, and in the team's own, one whose `acl` is another
team's. A title that names such a page, by its path or its id, reads `[restricted page]`.

**`docsworth drafts`** reads a draft's sources as `stale` does, and marks a draft whose source
changed since it was copied `re-sync`, with the change: copy it again before verifying it.

**`docsworth adopt --dates-from`** writes `sources` for each page it copies byte for byte from
a file in a `--dates-from` repository (unless `--no-sources`):
- `repo`: the repository's remote (`origin`, else its only remote), as its URL names it on the
  GitHub the config names, or through an SSH host alias. Another host, or a remote that's a
  path, names none.
- `path`: the one file on the remote's default branch (`refs/remotes/<remote>/HEAD`, as last
  fetched) that holds the page's content now; else the one file that held it before.
- `commit`: the newest commit on that branch that gave the file this content (the branch's head
  where only a merge put it there).
- Content in several files, or not on the default branch, or at a path `sources` can't hold,
  gets no entry, and adopt says why. A page's own `sources` is left as it is.

**Verifying** a page, with `docsworth verify` or the MCP `verify` tool, moves each source's
commit to its repository's default branch head: in the file, by `docsworth verify` or a draft's
verify PR, and in its record for a canonical page (Verification records).
- For each commit it moves, verify says whether the file changed since the old commit, with a
  link to the change, or why it couldn't tell. Once the commit moves, `stale` no longer
  reports the change, so check the page against it first. The MCP tool says so in its answer,
  and in the PR for a draft.
- A source that's gone, or isn't a regular file there, or can't be read, keeps its commit,
  and verify says so. Remove or replace it.
- Sources never stop a page being verified.
- The MCP tool names a source's repository and path only once its repository is
  confirmed as another one than the knowledge repo.

**Sources are reported, not gated.** A page whose source changed stays citable until its
review date. Whether the gate should refuse such a page is open, until the alarms on real
repositories have been counted true and false.

## ACL

`acl` narrows which callers the **MCP server serves** a page to:

- **`internal`:** anyone the server serves at all.
- **A team slug:** only members of `@<org>/<slug>`.

In a page the caller can see, a reference to a page they can't see (a link in any form,
a URL, or its path in text) reads `[restricted page]`: in its body, and in its title and
description wherever they're shown. A page that doesn't load counts as
one they can't see, and so does a link to a path under the knowledge root that is no page
at all: relative, or, with `github.repo` set, a GitHub URL into the repo on any branch.

Links are also read as a docs site serves them. A link to a hidden page's route reads
`[restricted page]` too: by its `slug`, by an `id` other than its file name, by its path
without number prefixes, or by its file's stem. So does a link without an extension that
names no page, file or directory in the repo (`/guides/gone`), for every reader. With
`site_url` set, a URL on the docs site counts as the route it names. A route written in
plain text, not as a link, is served as written.
See [security-model.md](security-model.md#the-one-read-path).

**`acl` isn't confidentiality.** GitHub has no per-file read permissions, so anyone with
read access to the knowledge repo can read every file in it. Keep confidential content
in a separate repository whose GitHub permissions match its audience. See
[security-model.md](security-model.md).

## Runbook sections

For the skills compiler, a runbook has these `##` sections. The heading match is
case-insensitive:

| Section | Holds |
| --- | --- |
| `## When to use` | Triggers: alerts, symptoms, requests. This becomes the skill's description. |
| `## Steps` | Numbered actions with exact commands. |
| `## Checks` | How to tell it worked. |
| `## Rollback` | How to undo it, or why it can't be undone. |

A canonical runbook missing any of these still lints. It's reported and skipped by
`docsworth compile`.

## Compiled skills

`docsworth compile` writes `skills/<id>/SKILL.md` in the Agent Skills format: `name` and
`description` frontmatter, plus string-valued `metadata`:

```yaml
metadata:
  source_id: rb-deploy-prod
  source_path: knowledge/runbooks/deploy-production.md
  source_sha256: <sha256 of the source file>
  owner_team: platform
  last_verified: 2026-10-15
  review_every: 90d
  review_due: 2027-01-13
  compiled_at: 2026-11-02
  stale: "false"
```

A skill is **stale** when its source page changed (`source_sha256`), was re-verified
(`last_verified`), stopped being canonical, or was deleted. `docsworth compile --check` exits 1
on stale skills. `--mark-stale` sets `stale: "true"` and prefixes the description with
`[STALE: …]`. Runbooks with a non-`internal` ACL are compiled only with
`--include-restricted`.

Compiling removes only skills whose `generator` is `docsworth`. A skill whose generator
is `agent-kb`, the pre-release name, is rewritten if its page still compiles. If it
remains, `--check` reports it, but it's never removed or marked, because that name now
belongs to another publisher: delete it by hand.

## Polish

`propose_edit` with `polish: true` proposes a restructure or rewording that must not
change what the page says. The agent sends the new `body` (what `read` returns as
`content`, rewritten), and the server keeps the frontmatter. Before any branch is
created, the server compares the current page with the proposed one and refuses
(`invalid`, naming the changes it saw, up to eight) unless all of these are unchanged.
Pages over 64 KB, before or after, aren't polished.

| Compared | How |
| --- | --- |
| Frontmatter | byte for byte |
| Code order | all code, fenced and inline, in reading order; and the code under each heading both versions have (ATX or setext, in a quote or a list item or neither, subsections included) stays under it. Headings match as written, apart from spacing and closing `#`s, and a repeated heading matches by its occurrence while both versions repeat it as often. Sections without code may move, and headings may be added or reworded |
| Code blocks, fenced (backticks or tildes) and indented (four spaces or a tab), in quotes and list items too | content, as CommonMark reads the page's block structure: a line is code only where CommonMark makes it code, and leaves code where CommonMark ends the block (a quote or list item that ends, an outdented line). Each line loses its containers' markers and up to the fence's own indentation, so moving a block into a list item or a quote is a polish but shifting its code isn't. Trailing spaces count (`\ ` ends a shell line differently from `\`), and so does a fence's info string (```` ```text ```` stays inert where ```` ```mermaid ```` draws a diagram), added, dropped or changed. The fence's characters and line endings are ignored, and a fenced block without an info string equals an indented one with the same lines |
| Reference definitions | read for the links that use them, and otherwise treated as invisible, as they render: nothing inside one counts as page text. A line is a definition only if CommonMark takes it as one: its destination in `<…>`, or bare with no space or control character and its parentheses balanced. Anything else renders, and is compared, as text. Code spans in a label, destination or title count as written, and labels match as CommonMark matches them (`[STRASSE]` uses `[straße]: …`). A page isn't polished at all if a definition-like line is indented by a tab or four spaces, has a label or title spanning lines, or follows an indented or `===` line: whether it renders depends on block structure this check doesn't model. Use `edits` there |
| HTML comments (outside code) | as a multiset, and kept out of every other row: a fact moved into a comment has left the page a reader sees. A comment inside a code block is code. A comment block (a line starting `<!--`, to its `-->`) holds text, as CommonMark reads it: code or a definition inside it isn't one. A comment opened mid-paragraph that wraps a code block makes the page unpolishable |
| Raw HTML (tags, processing instructions, declarations, CDATA, and any opener such as `<!--`, `<?` or `<div`, closed or not) | none may be added: an unclosed opener hides everything after it. A page that already has raw HTML (outside code), or a control character U+0000 to U+0004 (the check's own marks), isn't polished at all: where a tag sits decides what it hides (`<span hidden>…</span>`), which only a renderer could compare. Use `edits` there |
| Unusual characters | a polish may not add an invisible character (zero-width, soft hyphen, an ASCII control), even one the page already has or a letter from a script the page doesn't use (a Cyrillic `о` in an English word). Numeric entities and `&amp; &lt; &gt; &quot; &apos; &nbsp; &minus; &plus;` are decoded first, for this and for numbers and negation words. Other named entities are compared as written, each with what follows it: a polish adds, removes or moves none |
| Inline code, link targets | as multisets: order may change, nothing added or dropped. Each link is also compared with the text that shows it, as written apart from spacing, and its title, so links may move but not trade destinations or change what they say on hover. Link targets are inline and reference links (resolved through their definitions), autolinks (`<https://…>`, `<ops@example.com>`), bare URLs, emails and `www.` links, and HTML `href`/`src`, quoted or not. Punctuation after a bare URL isn't part of it, as GFM links it (`?!.,:*_~;` and an unbalanced `)`). A `](` that doesn't parse as a link is compared as written, to the end of its line |
| Struck-through text (`~~…~~`, `<del>`, `<s>`) | as a multiset, so striking an instruction out is a change |
| Task-list items (`- [ ]`, `1. [x]`) | each box with its task's text, as a multiset: tasks may move with their boxes, but ticking one, or moving a tick to another task, says a different step is done. A task's text stays as written |
| Words with digits (`TLSv1.2`, `IPv4`, `RHEL8`, `p99`) | as a multiset |
| Numbers (digits of any script) | each with its sign and the word after it (`-5 minutes`, `.5 seconds`, `3 retries`, `5-minute`) as a multiset, so swapping two numbers with different units is caught. Every run of digits in the visible text is compared too, whatever it's attached to (`on-c3`). A plural is the same unit. Case counts (`5 MB` isn't `5 Mb`, `500MB` isn't `500Mb`), except that a unit word of three letters or more may be capitalised (`5 Minutes`). Ordered-list markers aren't numbers where they surely start a list item (a `1`, after a blank line or a heading, or after list items at the same indentation), so renumbering a list is a polish; `retry\n3. times` is paragraph text in CommonMark, and its `3` is compared. The word may sit on the next line of the same paragraph; bold and italics are ignored |
| Negation and modal words | the count of each, in any case: not, never, no, must, should, cannot, can't, don't, doesn't, won't, shouldn't, mustn't, isn't, aren't, only, without, unless, except, nor, none, neither, always, and every other "n't" (didn't, wasn't, …) counted together, counted twice: with emphasis markers taken out and with them read as breaks, since an unclosed `**` is text in CommonMark (`no**t` isn't `not`) |
| Stated order, where clauses can be matched (below) | numbered steps keep their order, nested ones too, reworded, split or joined; "A, then B" isn't turned round; a condition written first in its sentence ("if", "when", "once", "unless") keeps the action it governs; and a numbered step stays under its headings, of those both versions have. Paragraphs may be split, steps numbered, conditions put first or last, and sections without code moved |

**How order is compared.** Both versions are read as clauses: sentences, cut at "then" and
after a condition that comes first ("if C, X"). A clause is known in the other version by its words,
without their endings, common words left out. A word counts for less the more clauses hold it.
For the order of numbered steps, half of a clause's words are enough, and more than half of the step's
must be found, in clauses whose own first word is one of the step's; a code span is one word. The
other three need three quarters of the words, both ways, and a step counts as moved to another heading
only where every clause of it is found, none of them under the old one. A clause that could as well be
another, or that holds most of another step's words, is matched to none, and nothing is refused for
what isn't found, nor for steps joined into one, nor for a condition of one counted word ("if it
fails"), nor for a "Then" that opens a sentence after more than one clause. "X if C" is read as one clause, since such an "if" may ask a question
("see if C"). A word held by more than eight clauses (or steps, for their order) doesn't count toward a match, so a page with many
steps alike is checked less.

Because the frontmatter and every link target are unchanged, a polished page stays as
valid as it was.

On a page that links to pages the caller can't see (shown as `[restricted page]` in
`read`), `propose_edit` takes only `edits`, and no polish. A whole `body` or `content`
written from the redacted view would overwrite or drop those links, and a polish
refusal would name them. An edit that writes `[restricted page]` is refused too. An
`append` is taken there: it adds to the end of the page as it is on the default branch,
so nothing written from the redacted view goes back into it.

The frontmatter can name a page the caller can't see too: a `supersedes` id that `read`
leaves out, or a link in the description or another field. On such a page, as the default
branch has it, `propose_edit` takes no whole `content`, which would drop them. A `body`
keeps the frontmatter as it is, and `frontmatter` sets fields. A `content` is refused too
where the default branch's frontmatter doesn't parse.

## Changing frontmatter fields

`propose_edit` with `frontmatter` sets any of a page's `title`, `type`, `status`,
`review_every` and `description` on the page as it is on the default branch, and opens a
PR like any other edit. `description: null` removes the description. To retire a page,
set `status: deprecated`.

- **Only the values change.** Each is written where YAML has the old one. So the other
  fields, comments (a changed value keeps its line's own), quoting, order and line endings
  stay byte for byte. A field that already holds the value isn't touched, and a missing
  one is added as the block's last line. `description: null` removes an empty
  `description:` too.
- **Values are checked.**
  - `type` and `status` must be from their lists, and `review_every` a period.
  - A title must be one line of 1 to 200 characters, and a description one line of 1 to
    280.
  - A string that YAML 1.1 would read as something else (`yes`, `2026-01-01`) is quoted,
    for site generators that read frontmatter that way.
- **With other changes.** It may come with `edits`, `body` or `append`, in one PR, or
  alone. It isn't taken with `content` (the whole file) or `polish`.
- **Refused:**
  - the protected fields (`id`, `owner_team`, `acl`, `last_verified`), by name, and any
    other key;
  - `status: canonical` on a page that isn't canonical on the default branch, whether by
    `frontmatter`, `edits`, `content`, a move or an add to an open PR. Only `verify`, by a member
    of the owning team, makes a page canonical, or `draft_page` with `verified` for a new one
    (New pages, below). That holds on GitHub as in local mode;
  - a value holding `[restricted page]`;
  - a page whose frontmatter on the default branch is a flow mapping, uses anchors or
    aliases, has a duplicate or quoted key, has a list or a map as the value of a field being
    set, or doesn't parse. Edit its text with `edits` there;
  - a page whose frontmatter is over 16 KB, which isn't parsed at all (as a page that big
    isn't served), and a change that takes it over;
  - a page with another field that's invalid on the default branch. The refusal names that
    field.
- **Pages with hidden links.** `frontmatter` writes none of the caller's view of the body,
  so it's taken on a page that hides links. Through `frontmatter`, a title or description
  that links to a page the caller can't see can't be replaced (or, for a description,
  removed) by them. A `supersedes` id that `read` leaves out stays in the file.

## Page templates

A new page in the web app starts from Docsworth's template for its type. A repo can have its
own, in `.knowledge/templates/`:

```markdown
---
title: Incident review   # required: what the web app's list shows, one line of up to 200 characters
type: guide              # required: runbook, service, guide or policy
dir: incidents           # optional: where the page starts, under the knowledge root
---
## What happened
```

- **The file's name is the template's,** in lowercase letters, digits and dashes. One named as a
  type (`runbook.md`) is what new pages of that type start from, in place of Docsworth's, and its
  `type` must be that one. Any other is one more choice.
- **A template isn't a page.** It has no id, owner, audience or review date, no tool gives agents
  one, and `lint` asks none of a page's rules of it. CODEOWNERS can still name the directory.
- **Its links are written as from a page in its `dir`** (without one, where its type goes: a
  service's as from `services/<name>/index.md`), and are rewritten for the new page's own directory as it's sent, as a move's are.
- **Everyone is offered the same ones,** so a template may name only what everyone can see: one
  whose text or title names a restricted page, or a page that isn't there, isn't offered, nor is
  one whose `dir` holds only pages with a restricted `acl`.
- **Limits:** the first 50 by name, 16 KB each, UTF-8, regular files directly in the directory. No
  symbolic link is followed. Files that don't end in `.md`, or start with a dot, are ignored.
- **`lint` reports each one that isn't offered** as an error (`template`), saying why, and warns of
  a field that isn't one of the three. One case it can't see: a server that also serves mirrored
  pages (`mirror.serve`) doesn't offer a template that links to a restricted one.

A repo without the directory works as it did before, and an older Docsworth ignores it.

## New pages (`draft_page`)

`draft_page` opens a draft PR that adds one page, on a `docsworth/draft/<id>-…` branch, or adds
the page to one already open (`pr_number`, below).

- **The server names it from the title.** Its id is `<prefix>-<slug>` and its file
  `<slug>.md`. The slug is the title's words in lowercase letters and digits, accents
  dropped: as many whole words as fit in 40 characters, less a filler word (`and`, `the`,
  `of`, …) that the cut leaves at the end. "Deploy a commit Railway skipped and check its
  status" is `rb-deploy-a-commit-railway-skipped`. Owners can rename it in the PR before
  merging.
- **A taken name is numbered:** `-2`, `-3`, up to `-20`, then `draft_page` refuses and
  asks for a more specific title.
  - **A name is taken** where a page holds its id or its path. That's any page: one the
    caller can't see, or one whose frontmatter doesn't validate. It counts on the default
    branch as it is now, read from GitHub, as well as in the server's checkout.
  - **It's also taken** where a draft PR Docsworth opened, still open, adds the path, or a
    page of that name. A PR is known by its branch, which names its first page, and by the
    pages it adds, each by its file's name (`pr_number` adds more). So a draft of the same
    name in any directory counts.
  - **Only a service in its own directory is an `index.md`:** a page titled "Index"
    elsewhere is `index-2`.
  - **In local mode,** the folder is checked again under its write lock, so two writes at
    once can't take one name.
  - **When it can't check:** where the server can't read every page on the default branch (a
    tree GitHub truncates, or more than 200 pages its checkout doesn't have), it refuses and
    asks for a pull.
- **What a number tells the caller:** that the plain name is taken, even by a page they
  can't see, and never by what. Their push access reads the whole repository, and in local
  mode the folder is theirs, so it's nothing they can't already read. A move's "already
  exists" says as much.
- **What can still give two pages one id** (`lint` reports it):
  - two drafts of one name opened at the same moment;
  - a page with the name merged after the draft read the default branch;
  - a draft renamed on its branch, which is still known by the name it opened with.
- **Where it lands.** The type's directory (`runbooks/`, `services/<name>/index.md`,
  `guides/`, `policies/`) or a `dir` under the knowledge root. CODEOWNERS must assign
  `owner_team` there, so the page lints. Where the plain name is another team's, the
  server tries `<owner_team>-<slug>` (id `<prefix>-<owner_team>-<slug>`), numbered the same
  way, in the same directory, so rules on file names (`runbooks/payments-*`) route the page
  to its team; if that isn't the team's either, `draft_page` refuses and names the
  directory. ADRs are written by hand.
- **What it holds.**
  - **Its status:** `status: draft`, never citable until, once merged, a member of its owning
    team verifies it, and verify's PR, once merged too, makes it canonical. With `verified`
    (below), `status: canonical`.
  - **Its fields:** `last_verified` today, `review_every: 90d`, the caller's one-line title and
    optional description, and `acl` `internal` or a team the caller is on.
  - **Its source:** a `source_url` becomes a first line, `> Captured from <url> on <date>.`
  - **What it replaces:** `supersedes`, at most 20 page ids ([Replaced pages](#replaced-pages)). Each must be a page the
    caller can see, and one the new page's readers can: `internal`, or for the new page's own audience. An id the
    caller can't see is refused as one that never was. The PR's text names them and
    who owns each, and the commit's message their ids (for a page added with `pr_number`, the commit alone). Those pages
    aren't changed, and nothing is said of them to agents until the new page is canonical.
- **Verified in its own PR (`verified: true`).** A member of the owning team who has read the
  page as written opens it `status: canonical`, so merging its PR makes it citable.
  - **Who may:** the team is checked live, as `verify` checks it, under `verify`'s policy too.
    Anyone else is refused.
  - **What the PR says:** it's titled `New page: <title>`. Its body's first line says it's citable
    once merged and who verified it.
  - **What the merger reads:** its diff is the whole page, so whoever merges it reads every word
    agents will cite. A draft's verify PR shows two lines.
  - **Local mode:** refused. The write is the page, and no review follows it, so a person
    verifies it afterwards, in the web app or with `docsworth verify`.
- **Several pages in one PR (`pr_number`).** The page is added to the caller's own open draft PR,
  as one commit moved fast-forward only.
  - **What the PR must hold:** every page it adds has the same `owner_team` and `acl`, and is
    verified as this one is or isn't. Each is a `.md` under the knowledge root, where the
    checkout has no page.
  - **Any other PR,** the caller's or not, is one `not_found`.
  - **A PR holds at most 20 files** (`check_pr`'s bound), so a bigger batch takes another.
  - **A name the PR already has** is numbered past, as any taken name is, and never named.
  - **`draft` can't go with it,** and local mode refuses it.

**How it's checked.** Besides its own tests, the guard is fuzzed against CommonMark's
reference parser (commonmark.js): pages are mutated at random, and no pair may change a
code block, inline code, a link (its text, target or title, and GitHub's bare-URL
autolinks), a digit or a negation word as commonmark.js renders it while the guard
reports nothing (`test/polish-fuzz.test.ts`, and `scripts/fuzz-polish.ts` for long
runs). Where CommonMark implementations disagree (a tab inside a link's or a
definition's parentheses), the page is refused rather than read one way.

**Not detected.** This is a structural check, not proof that the meaning is unchanged.
It doesn't see a renamed service or team in prose, a command written as plain prose,
a changed word that isn't a number's unit, a
number spelled out (`five`), two numbers with the same unit trading places (`wait 5
minutes`, `retry after 10 minutes`), bullets or plain sentences put in another order, a
step without code that was moved and also reworded, or taken out of its numbered list, an order
stated any other way ("before", "after"), code
moved across headings that were reworded in the same polish, a negation moved to
another clause, or a reworded sentence that now means something else. That's why the PR goes to the owner team like any other, titled
`polish(<id>): <title>`, with a body that lists what the guard compared, says which changes of
order it can't see, and asks for the diff to be read.

## Attachments and moves

A page's attachments (images, PDFs) live beside it, in a directory named after its file:
`runbooks/deploy-production.md` keeps them in `runbooks/deploy-production.assets/`, and
`services/payments/index.md` in `services/payments/index.assets/`. Link them relatively, as
`![The pipeline](deploy-production.assets/pipeline.png)`. A `.md` file in an `.assets/`
directory is still a page. A file belongs to the page whose `.assets/` is the nearest around it:
`deploy-production.assets/n.assets/x.png` is `deploy-production.assets/n.md`'s, not
`deploy-production.md`'s. Every part of Docsworth goes by that one rule.

- **Who may see one through Docsworth.** The web app shows an attachment a page links to only
  to a reader who can see that page and every page the file sits beside: the pages in its own
  directory, and the page whose `.assets/` holds it. So a file in a restricted page's `.assets/`
  is as restricted as the page, whoever links to it. Files outside the knowledge root, in dot
  directories, or of another type are never shown. Like `acl` itself, this isn't
  confidentiality: anyone who can clone the repo can read the files.
- **What `propose_edit` uploads.** PNG, JPEG, GIF, WebP and PDF, told apart by their bytes and
  matching their extension; at most 5 MiB each. Never SVG. A PNG's text chunks are dropped, and
  a JPEG or WebP carrying EXIF, XMP or IPTC metadata (a photo's location) is refused.
- **Moving a page** (`propose_edit` with `move_to`) keeps its `id`, moves its `.assets/` with
  it (refused when that holds a page, another `.assets/` directory, a link or a submodule), and rewrites relative and root-relative Markdown links to either, in the page and in the
  pages the caller can see, so each names the same file. Links written as HTML or as docs-site
  URLs aren't rewritten; `docsworth lint` reports any left broken. Moving a folder in the web app does
  the same for every page in it that the mover can see, in one change.

## Mirror namespace

Mirrored pages live under `mirror.out_dir` (default `.knowledge/mirror/`), never under
the knowledge root, and are never citable. Each file carries a `mirror:` frontmatter block
(source, native id, url, `last_edited`, versions, `owner_team` from a `team-<slug>` or
`owner-<slug>` label, labels, acl). Each source and space directory also holds
`_scores.json` and `_report.json`. Confluence pages with read restrictions, and their
descendants, are never written, and the report lists them by native id only. On Notion,
sharing is the only boundary: any page shared with the integration (under `root_page_ids`,
if set) can be written.

**Serving the mirror** (`mirror.serve: true`, off by default, and not yet recommended:
on the benchmark it was neutral on answer questions but just missed its bar on gate
questions). The MCP server then lists
matching mirrored pages in search under `mirrored`, at most 3, apart from `results`, each
with `citable: false`, its source URL and last edit. `read` takes a `mirror:` id and
returns the page, its text included as context, with `citable: false` and `flags: ["mirrored"]`. Filters on page type
or `applies_to` leave mirrored pages out; `owner_team` applies to them. The web app's index
and people's search hold the repo's own pages alone, so none of their filters shows a mirrored page.

- **Audience:** each space's `acl`, by the same rule as pages. A hidden and an unknown
  mirror id answer alike, and a team space's page taints the session like a team page.
- **Links:** in a mirrored page someone can see, links to a repo page they can't see
  read `[restricted page]` as they do in repo pages (by URL, say). In a page someone can
  see, mirrored or from the repo, links to a mirrored
  page they can't see read `[restricted page]` (and don't count toward ranking): markdown links (any title form, nested or escaped brackets),
  bare URLs, and Confluence's linked-title form. A link is matched by the page it
  names, so a relative path, a URL without its title slug, `?pageId=`, a Confluence
  tiny link (`/wiki/x/…`), or a Notion id in any form is caught too, also encoded,
  broken across lines or with markup inside, as for repo pages.
- **Ranking:** each audience gets its own index, so ranking, snippets and counts never
  draw on a page outside that audience.
- **What is served:** only files one of this user's mirror runs wrote and that are
  unchanged since, read through the records in the state directory. A new run is picked
  up without a restart. An `out_dir` that resolves outside the repo serves nothing, with
  a warning.

## Config (`.knowledge/config.yaml`)

```yaml
format: 1
knowledge_root: knowledge     # a directory in the repo, named relative to it: not . or .., not absolute, not in .git or .knowledge; a trailing slash is ignored
static_dirs: [website/static] # optional: directories a docs site serves at its root; lint reads /img/x.png there too
site_url: https://docs.example.com/docs/  # optional: where a docs site serves the pages; redaction reads a URL under it as a route
github:
  org: acme                 # required: team owners resolve to @acme/<team>
  repo: acme/knowledge      # optional: makes GitHub the ACL authority; enables PR tools
  default_branch: main      # optional: otherwise read from GitHub
  api_url: https://ghe.example.com/api/v3   # optional: GitHub Enterprise Server; a token goes to it only when DOCSWORTH_GITHUB_API_URL names it; otherwise, with repo set, the server refuses to start
sla:
  due_soon_days: 14
usage_log: true             # page-id-only read log for the owner digest
session_pages: [rb-deploy-prod, rb-rollback-deploy]   # optional, at most 50: ids the plugin's session pointer names, in order; only pages a reader on no team sees and can cite now (lint warns for the rest)
frontmatter:
  extra_fields: [sidebar_label, sidebar_position]   # keys a site generator keeps in frontmatter; lint doesn't warn on them
audit_log:                  # attributed audit log; off unless enabled
  enabled: true
  dir: /var/lib/docsworth/audit   # optional; default $XDG_STATE_HOME/docsworth/<repo>-<hash>/audit
  include_queries: false    # search text is not recorded unless true
  required: false           # true: nothing is answered or changed unless its event is written first (see security-model.md)
  retention_days: 365
policy:                     # org policy; every default keeps v0.1 behaviour
  admins: kb-admins         # lint: CODEOWNERS must make this team own the config and CODEOWNERS
  tools:                    # per-tool allowlists (search, read, list, stale, propose_edit, verify, draft_page); an empty list disables a tool for everyone
    propose_edit: { teams: [platform, payments] }
    comment: { teams: [] }  # people's comments in the web app; an empty list turns them off (a Docsworth before 0.9 refuses a config that names it)
  writes: enabled           # disabled: propose_edit, verify, draft_page and comments are not offered
  require_human_approval: false   # true: Claude Code asks on every write call
  include_stale: allowed    # denied: search and read never return a gated page's text
  identity_cache_seconds: 300     # team-membership cache for reads (30-3600)
audit_http:                 # pro: ship each event to a collector (SIEM) as it happens
  url_env: DOCSWORTH_AUDIT_URL    # env var with the https:// URL (http only on loopback)
  token_env: DOCSWORTH_AUDIT_TOKEN  # both names start with DOCSWORTH_AUDIT_
  required: false
skills:
  out_dir: skills
mirror:
  out_dir: .knowledge/mirror
  serve: false              # true: search lists matching mirrored pages under `mirrored` (never citable)
  sources:
    - kind: confluence
      base_url: https://acme.atlassian.net   # CONFLUENCE_BASE_URL's site: the credentials go only there
      spaces: [{ key: ENG, acl: internal }]
    - kind: notion
      root_page_ids: []     # empty: everything shared with the integration
      acl: internal
digest:
  slack_webhook_env: SLACK_WEBHOOK_URL
  team_webhooks: { security: SLACK_WEBHOOK_SECURITY }
```
