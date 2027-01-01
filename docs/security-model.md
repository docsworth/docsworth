# Security model

What Docsworth protects, how, and what it does not.

For a security review, start at [enterprise/README.md](enterprise/README.md): the deployment
modes, the checklist, who is responsible for what, and a pre-filled questionnaire.

## Who decides what a caller sees

| Mode | When | Caller identity | Sees | Can write |
| --- | --- | --- | --- | --- |
| GitHub | `github.repo` set | The caller's own token (`GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`) | `internal` pages plus pages whose `acl` is a team they're on | Opens PRs if the token has push access |
| GitHub, no token | `github.repo` set | none | **Nothing.** The server refuses to start. | no |
| Local-only | no `github.repo` | the local person: their own `local.yaml` (outside the folder) names them and their teams for it | `internal` pages plus pages whose `acl` is one of those teams | Writes the folder; a canonical page a write changes becomes a draft until a person verifies it ([Local mode](#local-mode-the-folders-writes)) |

- **Startup fails closed.** If the token can't prove access to the repo (401, 403, 404,
  network error), `docsworth mcp` exits instead of falling back to anonymous. The one exception is a
  team's to turn on: [while GitHub can't be reached](#while-github-cant-be-reached).
- **Team membership** comes from `GET /user/teams`, filtered to the configured org.
  - **Caching:** it's cached for `policy.identity_cache_seconds` (default 300) and re-read live before every write.
  - **No `read:org`:** a token without it gets no teams, team pages stay hidden, and a warning goes to stderr.
- **SSO:** single sign-on is GitHub's.
  - **Not SSO-authorized:** in an org that enforces SAML SSO, a classic token that isn't authorized for it fails closed with an error naming SSO and GitHub's authorization link.
  - **Teams withheld:** if GitHub leaves out the org's teams for the same reason (`x-github-sso: partial-results`), team pages stay hidden and a warning says why.
  - **MFA** is enforced by the GitHub org or the IdP.
- **Tokens:**
  - **Accepted:** classic and fine-grained personal tokens, OAuth tokens (`gh auth token`) and GitHub App *user* tokens.
  - **Refused at startup:** GitHub App *installation* tokens (`ghs_`). They act for no person, so they can't carry anyone's team ACLs or put a name on an audit event.
  - **A pinned account:** `git config docsworth.githubUser` in the knowledge repo (or `DOCSWORTH_GITHUB_USER`) names the account to act as. `gh` gives that account's token, and a token from the environment that's another account's is refused at startup. A commit can't set it: git config isn't in the repo's history. Unpinned, `gh auth token` is `gh`'s active account, which any tool can switch.
- **Deprovisioning** comes in two parts:
  - **Removal from the org,** which SCIM or EMU usually drives: the token loses repo access. Writes stop at once, because they re-check live. Reads stop when the cache window ends, or at once after any failed live check. (With `policy.github_unreachable: internal`, a machine GitHub doesn't answer at all can go on reading `internal` pages: the next section.)
  - **Removal from a team,** which needs IdP group to team sync configured in GitHub: that team's pages are hidden once the window ends.

## While GitHub can't be reached

GitHub says who may read, so while it's down nobody can be confirmed, and by default nobody is
answered. An on-call team then loses its runbooks in a GitHub incident, though they're in the clone on
its own disk. With `policy.github_unreachable: internal` in the config, `docsworth mcp`, `docsworth
serve` and one person's login service go on answering, as follows.

- **What's answered:** `internal` pages, and mirrored spaces whose `acl` is `internal`: what a reader on
  no team sees, which is part of what every reader sees. So an outage shows nobody with access a page
  that GitHub wouldn't.
  - A team's page gets the not-found of an id that isn't there.
  - A tool the policy keeps to some teams is refused, and leaves the list.
- **What isn't:** every write, comments and `verify` too. Each asks GitHub first, as always, and is
  refused without its yes. What only reads GitHub (`check_pr`, a page's open pull requests) says at once
  that it can't be reached, and sends nothing.
- **Every answer says so,** in `github_unreachable`: since when, and that a team's pages may be missing.
  It's added where every tool's answer passes, so none can lack it, and it's the same on each: it never
  says how much is left out. The web app and the extension show a bar on every screen.
- **For whom:** only someone GitHub has confirmed on this machine, with this token, in the last 90 days.
  - A note in the state directory says so: `$XDG_STATE_HOME/docsworth/<repo>-<hash>/github-confirmed.json`,
    0600, with the API's address, the repository, the login, when GitHub was asked, and the token's SHA-256.
    Never the token.
  - **A no ends it:** it's kept beside the note (an empty file, `github-refused-<hash>-<time>`), and a yes counts
    only if it was asked for after the last no. So GitHub going away after a refusal opens nothing: not after a
    restart, nor in another server on the machine, even one that was waiting for a yes when the no came. Where
    the directory can't be written, the note is emptied in place.
  - It's a safeguard, not a wall: whoever can write that file can read the clone.
- **What counts as unreachable:** no connection, no answer in time, or a 5xx.
  - **A 401, 403 or 404 is a no,** and so is a token of another account than the pinned one. One is
    enough, whatever else GitHub did: the account and the repository are asked together, and a 404 beside
    a 503 or a rate limit refuses. A status that arrived counts, even where its body never ends.
  - A rate limit, any other 4xx, or a 200 that isn't GitHub's JSON (a proxy's page) is neither: refused.
  - A token that may not list teams is a confirmed reader on no team, as ever.
  - So an incident in which GitHub wrongly answers 401 or 404 closes everything.
- **How it ends.** GitHub is asked again every 30 seconds, and by every write. A yes gives everything back in
  the same session. A no refuses from the next call. A call goes by who its caller was when it began: its
  pages, its mark and its audit event.
- **A session that loses GitHub** keeps its teams' pages until `identity_cache_seconds` ends, as before,
  or until a write that GitHub doesn't answer. With the exception on, a start or a call waits 10 seconds for
  GitHub, once.
- **The audit log** names the login in the note, with `confirmed: false` on the actor of every such event.
- **What it costs.** Someone removed from the org, whose machine hasn't reached GitHub since, or who blocks it,
  can go on reading `internal` pages until GitHub answers that machine once, or for 90 days. They're the
  pages in their own clone, no newer than their last fetch, which needed access too
  ([`acl` isn't confidentiality](#acl-isnt-confidentiality)).
- **Never on a team server.** Its people may have no clone, and the server holds everyone's pages. The key
  does nothing there, and the log says so.
- **The policy is read from the person's own clone,** as all of it is on a laptop: this is a team's setting,
  not a lock.

## Roles and policy

Roles are derived from GitHub and `policy:` in `.knowledge/config.yaml`. None are stored.

| Role | Who | May |
| --- | --- | --- |
| Guest | on a team server, someone with no GitHub account whom its admin let in by name, where the repository takes guests (`policy.guests: internal`) | read `internal` pages in the web app, and comment on them ([Guests](#guests)) |
| Reader | anyone whose token can read the knowledge repo | search, read, list, stale and check_pr: `internal` pages, plus their teams' pages |
| Contributor | push access, and `policy.tools.propose_edit` (if set) names one of their teams | open edit PRs |
| Commenter | push access, and `policy.tools.comment` (if set) names one of their teams | comment on pages they can see, in the web app, and report a problem with one through an agent |
| Owner | member of a page's `owner_team` | verify that page: a record for a canonical page, a PR for a draft; delete a comment on it |
| Admin | member of `policy.admins` | approve changes to the config and to CODEOWNERS, as the *only* owner of the winning CODEOWNERS rule (lint errors otherwise, because any one co-owner's approval would satisfy GitHub) |

The admin role is real only when three things hold. Lint can see none of them, so `docsworth access-review` reports all three:
- **Code-owner review is required:** by branch protection or a ruleset.
- **No one can bypass it:**
  - repository admins, unless protection is enforced for admins
  - users, teams or apps on a bypass list
  - ruleset bypass actors. GitHub shows those only to admins, so for anyone else this reads "unverified".
- **The admins team has write access to the repo:** GitHub ignores a CODEOWNERS team without it. The same goes for every owner team.

**Policy controls:**
- **Per-tool allowlists:** checked on every call before any page is resolved, so a refused `read` says the same thing for every id. A refused tool also drops out of that identity's `tools/list`. An identity with no teams (local mode) is refused any allowlisted tool.
- **When the tool list is computed:** at session start, after every call, and every 15 seconds. The timer matters because a disabled tool's calls never reach a handler. The config is re-read when it changes, so a tool the policy now refuses is disabled, one it now allows is enabled (the approval flag follows too), and the client is sent `list_changed`. Every call is also checked against the current policy.
- **Comments have a name of their own, `comment`,** as nobody reviews one. An agent's `report_problem` answers to it too, since it writes a comment. A config that switches off `propose_edit`, `verify` and `draft_page` one by one leaves both on: add `comment: { teams: [] }`, or use `writes: disabled`, which covers them.
- **`writes: disabled`:** disables the write tools, so they leave `tools/list`. A call is refused before GitHub is asked anything.
- **`include_stale: denied`:** keeps gated pages out of search results, and their text out of `read`, even when the agent asks with `include_stale`.
- **What `include_stale` doesn't cover:**
  - **`ui_page`, the web app's page view on `docsworth serve`'s HTTP sessions:** returns any visible page's text, gated or not, for a person fixing it. Any MCP client holding the serve token can call it: it's a tool, not a boundary only the app can cross, and `include_stale: denied` doesn't reach it.
  - **A mirrored page (`mirror:` id):** always read with its text, as labelled context.
- **`require_human_approval`:** sets `anthropic/requiresUserInteraction` on the write tools, so Claude Code asks on every call in every permission mode.
  - That is client behaviour and defence in depth.
  - The controls are PR-only writes, CODEOWNERS and branch protection.

**Where the policy is enforced.** On a laptop (stdio) the policy steers the agent, but it lives in the user's own clone, and they can edit it. Every write is still enforced by GitHub: push access, branch protection and code-owner review. A policy no user can change needs the server run centrally, where the config comes from a clone users don't control.

## The one read path

Every tool resolves pages through a single `visiblePages(identity)` view, so no tool can
bypass the filter:

- **Applied everywhere:** search, read, list, stale, check_pr, and the write tools.
- **`check_pr` reads a PR back,** and its own files decide which pages it touches, never
  its branch name, which anyone with push can choose. Each page must be visible on the
  default branch where it's there, through `visiblePages`, and as the PR's head has it.
  The head's page isn't in the loaded repo, so that side is checked with `canSee` on the
  exact blob, parsed by the loader's own parser. A PR touching a page the caller can't
  see, or one without a Docsworth PR's shape (its branch, base and files), gives the same
  `not_found` as a number with no PR. The shape isn't proof of authorship: anyone with push
  can open a PR of that shape, and it's reported like Docsworth's, with only pages the
  caller can see.
- **What `check_pr` can still show:** its timing, and an `unavailable` when GitHub fails
  partway through, can tell that a PR got past the first checks. No page's id, title,
  path or text comes with it, and the caller's own token can already read that PR on
  GitHub. A server that read PRs with a shared token would have to revisit this.
- **No existence oracle:** a hidden id and an unknown id produce the same `not_found`
  error, so a write naming a page can't be used to probe for it. A new name can say it's
  taken, which push access shows anyway: a move's destination, and a drafted page's number
  (New pages, below).
- **Guesses:** a path, id, title or address that someone types is answered the same whether it's a hidden page's or no
  page's: the words, the code, the fields and what GitHub is asked for. That holds for what they typed in an earlier call
  too, on their own open pull request. What a page hides from them is judged by the page as the default branch has it, and
  the rest by their own text as they wrote it. `test/typed-guesses.test.ts` calls every tool with a guess in two repositories
  that differ only in whether it's right. What's left is below. All but the last needs push access, which lists the
  repository's files anyway, or is a folder of the person's own:
  - **A text read back from a pull request** (`ui_pr_page`, and a new page's title in `check_pr` and `ui_my_changes`) is redacted as
    any text is, so a path written with no link reads `[restricted page]` only where the page is there. A page merged with one
    reads so too, and so does one in a local folder, where what the page hides is judged by its file. To close it, a path that names
    nothing would have to be hidden as well, and its writer couldn't then see or change that line in the web app.
  - **A comment or a problem report** with such a path is refused only where the page is there (Comments, below). To refuse both would
    stop someone reporting that a file is gone.
  - **A name that's taken:** a move's destination and a new page's number, as above.
  - **An image on their own pull request** (`ui_attachment`) beside a hidden page is the same `not_found` as one that isn't there, but
    GitHub isn't asked for it.
  - **A word, in a search:** `search`'s scores and order weigh it by how many pages of every audience hold it, so they can hint that a
    hidden page has a word, never which page.
- **No hidden directories:** `list` only reveals directories that contain a page the
  caller can see.
- **Redacted links:** references from a visible page to a hidden one read
  `[restricted page]` in `read` content and search snippets, and in the page's title
  wherever one is shown: `read`, `list`, `search` (its `excluded` too), `stale`, `check_pr`
  and the web app's views. A title is free text, redacted as the body is, for each reader.
  The search index is built from redacted text (the title, the body, the description and
  the headings alike), so a hidden page's title in a link, or its path in a visible page's
  title, can't influence ranking either.
  A page can't make the placeholder a link: the web app and text snippets read pages
  through one parse (`src/core/gfm.ts`), which turns any link or image labelled
  "restricted page" back into the placeholder's text, and any whose label holds the
  placeholder into its label's text. That covers a definition for it, a `(target)` or
  `[label]` written right after the link redaction replaced, and a link around it. Nor is
  the placeholder ever read as a definition, so a redacted `[term](page.md): word` line
  keeps it. What a page doesn't show (an HTML comment or tag, a cell past its table's
  width) shows nothing on the web page or in a text snippet, placeholder included; it never
  names a hidden page either way. Agents reading `read` get the markdown as written.
  `packages/ui/scripts/fuzz-placeholder.ts` checks that no rendered link shows it.
  Text snippets (`snippets: "text"`, for the web app) are cut from the same redacted
  text with its markup taken out. Like a markdown snippet, each is at most 240 characters
  of a page the caller can see, around the query's words, and a hidden page contributes
  nothing to it. Without markup those characters hold more words: a team that may search
  but not `read` (`policy.tools`) sees excerpts either way, never more than 240 characters
  of a page per result. A text snippet isn't cut to the markdown one's window, because that
  window can end inside markup, which is what text snippets exist to avoid.
  - **In place:** common links (inline, reference-style with their definitions, and
    quoted HTML `href`s) are replaced alone, and the rest of the line stays. A definition
    leaves no line, unless its paragraph goes on in the line after it: there it leaves
    the placeholder, so what follows reads as it did (left blank, an `<img>` alone on the
    next line would start an HTML block, and the references after it would read as raw
    HTML). A lone `-` under it goes with it. A link goes in place only where CommonMark
    reads one starting at its `[`, or none around it (a link in code or raw HTML): one a
    code span, tag or escape before it holds is a longer link's, whose label starts
    further back, and its whole block goes: it stays as written for the sweep, which takes the
    block's lines with its own, so nothing the sweep under-reads in that block (a raw `<xmp>`, an
    anchor never closed) stays. Each is cut only where the cut leaves what the sweep reads as it was,
    checked by parsing what's left. CommonMark must read the same blocks after it (cut from a
    `[` in a fence to a `]` after it, or through the `?>` that ended an HTML block, the rest of
    the page read as code or raw HTML, where the sweep reads no link and a hidden link's label
    stayed); the one change allowed is the placeholder reading as a one-line definition of its
    own label (`[restricted page]: required`). And the sweep must read the same destinations
    outside the cut, tags' and links', each to the same lines: a cut that took a backtick
    paired the ones around it over an anchor's tag, one that took a comment's `-->` in an HTML
    block hid an anchor in the comment, and one that took the `[` of another link (in a title,
    after an escaped `\[`) left that link's text. A span holding a tag is cut only where
    CommonMark reads it as a whole link, from its `[` to its end, holding only tags its `</a>`
    closes (a short list of phrasing elements': an `<object>` puts a marker in its way, and the
    text after the link is the anchor's): elsewhere the tag is a browser's, which carries an
    anchor's text into the blocks after, and with its tag cut, the anchor's text there stayed.
    An anchor is cut, to its `</a>`, on the same terms: where its blocks and the readings around
    it are the same after, and its text holds only whole tags of that list, so the `</a>` ends
    it. Any other stays whole for the sweep.
  - **Then a sweep that fails closed** (`src/core/references.ts`): any line that still
    names a hidden page goes whole. That covers every form a reader resolves: link text
    with nested or escaped brackets, definitions inside quotes and lists or with the
    destination on the next line, unquoted attributes and `img src`, values broken
    across lines, character references, backslash escapes, percent-encoding (`%2F`
    included), `\` as `/`, GitHub and other URLs ending in the page's path, and the
    path written in text or code, also as it renders: paired markup inside a path is
    gone on screen (`security/**x.md**`, a link or code span inside it), and so are
    comments and invisible characters on its line; a path wrapped across lines reads
    whole. A `<br>` is read both ways: as nothing, and as the line's end the page view and GitHub draw,
    so `one<br>security/**x.md**` holds `security/x.md`, and a URL before a `<br>` ends there. An address
    broken to fit a cell (`security/<br>x.md`) is read over as many as four such lines with other words
    above and below it, and over any number with none. Not read whole: a path that both a `<br>` and the end
    of a source line break, with other words before it (no cell holds one), and a file name whose own space
    a `<br>` stands for, broken by another too. Paths
    are compared as a case-insensitive file system would compare them, and Unicode
    composed or not, so `../Security/X.MD` and a decomposed `café.md` count too.
  - **Line endings** are read as CommonMark reads them: `\r\n` and a lone `\r` end a line
    too, and a line marked takes the whole line it stands in, as written.
  - **How the sweep decides.** A path can end only with its page's file name, so the
    sweep looks only where a hidden page's file name ends, and reads back every place
    the reference could start. One that resolves to a hidden page as a link redacts the
    line. One that resolves to a visible page settles what a relative path there means:
    from inside `team space/`, `security/x.md` is `team space/security/x.md`, even if a
    hidden `security/x.md` exists. A URL still counts by the path it ends with. Otherwise
    the most specific path the text ends with decides.
  - **Which lines go.** From the earliest place the reference could start to the name,
    but none above the CommonMark block that holds the name (a paragraph, heading, code
    or HTML block): no reference CommonMark resolves spans two blocks, so a heading or
    paragraph above a hidden path stays. A browser reads a tag on across blocks from raw
    HTML (an HTML block ends at a blank line with a quote still open, and a paragraph's `'`
    closes it), so the lines go from the first block holding raw HTML, if it's higher (a bare
    `<br>`, which leaves nothing open, aside);
    above it, CommonMark's output leaves no tag open. Below a line the first pass changed, the lines go
    from that start wherever it is: a link replaced from inside its label can leave the
    label's start a block above, and a blanked definition can make the rest of its
    paragraph an HTML block. In a text with a lone carriage return, which CommonMark and a
    browser read as a line ending but the sweep doesn't, the lines go from that start too.
    - **A table's row is a block of its own,** so a path typed in a cell takes its own row, all its cells
      with it, and neither the row above nor the delimiter row, whose words stand before the path. No path
      runs through the `|` that starts a row. That holds only where every reader sees a row there: each row
      starts with a `|`, and not one alone, in the containers and at the column of the delimiter row; the
      delimiter row has as many cells as the header row, counted as GitHub and the page view both count them;
      and every line down to the next blank one starts with a `|` too (the GFM tables point below says why).
      It holds under a line the first pass changed as well. Any other line goes with the ones above it, as in
      a paragraph.
    - **The table holds.** A row that goes is written as a row, `| [restricted page] |`, and a header row
      keeps its number of cells: with fewer than the delimiter row, no reader would see a table.
  - **Pages that didn't load** count as hidden: their ACL can't be read. So does a link
    to a path under the knowledge root that is no page at all, in any form: a second
    pass reads every place a destination stands (after `](`, after a definition's `]:`,
    and in a tag's URL attributes, `srcset`, an iframe's `srcdoc` and a refresh among
    them, with tags read as CommonMark and as a browser reads them; inside quotes and
    lists, across lines, and in a raw HTML block as written; resolved against a
    `<base href>` too, as a browser resolves it) and refuses it as the first pass does.
    A destination is read whole, even where it holds the next one's `](` or `]:`
    (`[v]:` over a line `[ref]:` is the destination `[ref]:`); one holding more than
    eight of them fails closed unread. One after `](` takes its lines from its link text's
    `[`, which may stand lines above (where a code span or tag could hold a bracket, from
    its paragraph's start). A hidden anchor's lines run to where a browser ends its text, its
    label; a tag still open at the end of the markdown is read to the end, since the
    renderer's next tag closes it. Both only where the tag renders as HTML: in code it's text.
    - **Its end** is the first `</a>` a browser surely reads as one where the renderer puts
      it: not one in a code span, a comment, a tag's value, an image's destination,
      description or reference label, or after a `\`, nor `</a` and a character HTML reads as
      no space, nor one where a browser reads no tag across blocks (a value, comment,
      processing instruction or other bogus comment, `<!-x` and `</1` too, that an HTML block
      leaves open: a bogus comment runs to the first `>` the renderer writes, through a tight
      list's paragraph, which has no `<p>`). Or, before it, the next link or anchor that
      renders, which a browser closes it at: a link only where commonmark.js renders an
      `<a>` (not a `[x](y z)` that is no link, an autolink in code or an HTML block, or a link
      in an image's description, which is alt text), and only one whose `[` is placed for
      sure (where a code span or tag may hold its bracket, read on past it: that only takes
      more); an anchor only where it surely renders (not an escaped `\<a`, nor one in an
      image); and neither where a browser reads no tag.
    - **Never closed.** With no such `</a>`, or none but one that may yet render (in an image's
      alt text a quote ends, say), a browser links the rest of the page: it's read to the next
      link or anchor that renders, or to the end (the owner's decision, 2026-11-30; it was a
      known gap). One whose tag is text, an escaped `\<a` in a paragraph's text (outside every
      tag's span, with no comment or the like opened before it in its block, and no image's alt
      letting a value render: commonmark.js writes it `&lt;a`), reads to its first `</a>` as
      written, or with none takes its tag alone.
    - **GFM tables.** commonmark.js has no tables: it reads a pipe table as a paragraph of
      pipes, joined to the lines before it. A GFM renderer that shows raw HTML writes those lines
      as a paragraph of their own, then a `<table>`: a browser rebuilds an anchor left open
      there around the table, each cell's marker hides it from a link, anchor or `</a>` in the
      cell, and the text after the table is its text too. So the lines from each header row (a
      line a delimiter row follows, read loosely enough to take every renderer's tables) to the
      next blank line end no anchor. Nothing there counts, nor anything that runs into the header
      row from the line before: the anchor reads on past them, to what ends it after, or to the
      end (fail closed, the owner's decision, 2026-12-02).
      - **Only plain rows keep that to the blank line.** A plain row's block quote markers and
        spaces start with the delimiter row's as written, and
        it starts with a pipe (with nothing that may open a block, where the delimiter row has no
        pipe before it). Past any other line, those lines run to the end of the page, and with
        them what the next two points read: every anchor after renders, and no reference ends one. GitHub may end the table there, or a container
        commonmark.js reads that line in lazily, and then open blocks commonmark.js doesn't, so
        the two read code and links in different places past the blank line: a list GitHub
        closed, a list item from `2.` holding a fence, an HTML block a tag alone opens after a
        table, swallowing a fence or the rows after. Lines end at a lone `\r` too.
      - **On the table paragraph's lines, from its first, anchors are read as rendering.** That
        holds even where commonmark.js reads one as code, in a comment or in another tag's value
        that it pairs or ends in the table's lines, since GFM reads those lines apart (each `<a`
        CommonMark's tag pattern reads there). Past a line that isn't a plain row, GitHub may open
        an HTML block and pass it on raw, where a browser reads tags its own way (an attribute's
        name CommonMark refuses, a value a tag before carries across lines), so there each `<a`
        nothing else reads as a tag's start is read as an anchor too, its tag as a browser reads
        one, up to the next such `<a`. One whose tag runs past it may hold an `href` no reading
        sees, and so may an anchor whose tag is read over a blank line (where GitHub's block ends
        and the text after may be escaped, a quote `&quot;`), so their lines go to the end of the
        page for a reader with any page hidden. Where
        one of them holds a `]:`, no reference ends an anchor anywhere: a definition there may
        be none to GFM.
      - **The one exception** is a `</a>` or `<a` wholly on the line the anchor's tag ends on,
        with no backtick or `<` between them, which could open what holds the end. GFM reads that
        tag whole in one block or not at all, and past plain text the end renders in that block
        too, raw, whatever the block: a cell's end would end the anchor there, and the line goes
        whole. (An image's `![` between pairs for the reading of what renders already.) A link there doesn't
        count, because an HTML block GitHub opens after a table writes it as text. Past a lazy
        line, GitHub's paragraph may run past commonmark.js's, so a backtick before the end may
        pair to GitHub alone; in such an HTML block, `<?` is a comment to a browser.
      - **An escaped `\<a`** past a line that isn't a plain row is read as an anchor too: GitHub
        may read it in an HTML block there, raw, where it is a `\` and an anchor.
      - **The pass in place** leaves an anchor that touches the table's lines to the sweep.

    - **Kept open past its `</a>`.** A link (inline or by reference) or an anchor runs to the
      end where its text holds what a browser's `</a>` can't close past:
      - an `<object>`, `<applet>`, `<marquee>`, `<template>`, `<select>`, `<svg>` or `<math>`,
        a raw-text element (`<xmp>`, `<textarea>`, `<plaintext>`, `<script>` and the like), or
        a comment that doesn't end before its `</a>` (at an end tag, or a comment's `-->`, that
        reaches the browser raw: not one in a paragraph's text, which is written escaped);
        each read as written, in a tag's value too (an image's tags reach the browser raw in
        its `alt`, where a quote ends the value);
      - a `<table>`, a cell or a caption still open: the table puts it out of the `</a>`'s
        scope, and a cell's or caption's marker hides it from the next `</a>` or link. A
        paragraph's counts too, as in quirks mode, where it closes no `<p>`: the markdown has
        no doctype, and its HTML parsed alone is read so (the owner's decision, 2026-11-30);
      - eight of HTML's special elements (`<div>`, say) still open: the adoption agency moves
        it past at most eight, then leaves it open. Those the renderer opens count too: each
        block quote, list and item holding the block of what ends it (its `</a>`, a link or
        anchor, where it stands) but not its tag's, that block's `<p>` or `<hN>` (a tight
        list's paragraph has none), and each container, paragraph or
        heading opened since that holds a start of the page's own (one can stand between the
        renderer's end tag and its element: a `<button>` keeps its `</p>` from the `<p>`). An
        anchor in an HTML block has no `</p>` to close it, and one in a paragraph may outlive
        its `</p>` (a `<div>` before it closed the `<p>`, or a `<button>` after it stands in the
        way).

      Those are read as a stack that never holds fewer than a browser's: each start that may
      render pushed (past a processing instruction's first `>` too), and an end tag that
      renders, not where a browser reads no tag, popping its element only where it's the last
      still open (one further down a browser may have closed already, a `<p>` a `<div>`
      closes, and ends nothing; popping to it took the elements above it), and, for a name the
      renderer writes too (`<li>`, `<ul>`, `<blockquote>`, `<p>` and the like), only in its
      start's block (past a block boundary the renderer may have opened one of that name above
      it, which a browser closes instead). They're read from a
      link's `[`, a reference's too, or its block's start where that isn't sure: an element
      opened before its text holds it, and stays out of it. A reference whose text can't be
      placed counts them in its text as a parse reads it, closed or not.
    - **Foreign content.** An anchor after an `<svg>` or `<math>` start that no end tag of it
      closes before it, wherever that start stands, runs to the end: there an `<a>` is foreign,
      and a link or anchor after it nests in it, ending nothing. (A paragraph's `<p>` breaks
      out of it, but a tight list's writes none, nor do HTML blocks.) Each is counted apart,
      closed only by its own end tag where one surely renders (not escaped, nor in a value); a
      self-closing one opens nothing. The pass in place leaves every anchor after either's
      start to the sweep.
    - **An image's alt text that breaks out.** Where it holds a tag with a `"`, commonmark.js
      writes it raw into the `alt` value, which that quote ends, and a value it opens may run
      on to a quote anywhere after it: from the first `![` as written on (escaped or in code
      too), nothing is sure. A hidden link, reference or anchor whose `</a>` would come after
      it reads to the end (a reference whose text can't be placed, on such a page, always), a
      link there ends no anchor, every URL attribute there is read wherever it stands (in
      another tag's value or a comment, at any depth), a refresh's `content` and a `srcdoc`'s
      document too, its lines from the image's (a title may stand above it), and the pass in
      place leaves a link holding an image and a tag to the sweep.

    A definition renders no text, so its label keeps nothing open. The pass in place cuts an
    anchor only to a `</a>` that ends it. These read parts of a browser's tree construction,
    each to fail closed; they aren't a parser, and a corner none of them reads may still end
    an anchor's text sooner than a browser does.

    An iframe's `srcdoc` is read by every sweep as a document of its own, with its
    parent's base; nested more than three deep, it fails closed. A path that is no page mentioned in text, not as a link, is served as
    written: it names nothing to protect. A hidden page's path in a destination's query
    (`?next=…`) is the name sweep's, as anywhere in text.
  - **A GitHub URL into the repo** (with `github.repo` set; blob, raw and the rest, on
    any branch, and on GitHub Enterprise Server's host; parsed by the platform's URL
    parser as a browser parses it, so a port, userinfo, `www.`, case, or a host written
    in fullwidth or percent-encoded don't matter, nor does an escape in its path that stands for
    nothing, the rest of which is still decoded) counts the same way, as a link,
    an attribute or a bare URL in text: a page on another branch never loads here, so its
    ACL can't be read. Other URLs count by the loaded pages they name, since nothing ties
    them to this repo; so do the repo's own when it runs locally, without `github.repo`.
  - **Routes, as a docs site serves them** (the owner's decision, 2026-11-13). A link is
    also read as Docusaurus routes it. Each page has one route:
    - its `slug`;
    - else its directory and an `id` other than its file name;
    - else its path without number prefixes (a category index at its directory: `index`,
      `README`, or a file named after its directory, by the names as written).

    A real Docusaurus build agrees: Hermes Agent's 334 pages, and test pages for each
    rule, are served at the routes Docsworth reads them at.

    A hidden page's route, or its file's stem (`sec/1.0-plan`), hides a link to it,
    wherever a destination stands. A visible page's route keeps one. Where two pages share
    a route, hidden wins. Pages that didn't load count as hidden, with their `slug`. A
    relative link is read from the page's URL, with and without a trailing slash; a
    root-relative one also without a leading `docs/`.
    - **A route that names nothing fails closed.** A link CommonMark parses (or an
      attribute) to a route no page has reads `[restricted page]`. So a hidden page whose
      route can't be read never shows its label, and broken links of that shape read
      `[restricted page]` too. A docs site's generated pages (`/category/…`, `/tags/…`)
      are among them. A link to a file or directory in the repo outside the knowledge
      root (`/src`, `/Makefile`) keeps its label.
    - **Where a browser goes.** Each destination is read as CommonMark and HTML decode it,
      too:
      - `x&#46md` has no reference without its `;`, so its `#` starts a fragment;
      - a markdown `\` reaches the href as `%5C`, which a browser keeps, so
        `zz\../../x.md` climbs one directory, not two; `%2F` is no separator either while
        a browser resolves `..`, and a server then decodes what it's sent and resolves it
        again;
      - `/%2Fgithub.com/x` is a path, not a URL.

      A route naming nothing fails closed only by that reading. A hidden page by any
      reading hides.
    - **Full URLs to the docs site,** with `site_url` set (`https://docs.example.com/docs/`),
      are read as the routes they name, wherever they stand: a link, an autolink, a bare
      URL, in code. The host and port must match (`www.` and another port are other
      services); the scheme needn't; the prefix matches at a segment boundary. One naming
      nothing fails closed only as a link: text around a bare URL can cut it short. A URL
      elsewhere holding one (an archive's copy of a hidden page) counts by the page it
      names, as one ending in a hidden page's path does. It's read from every place the
      site's host starts: as written, or wherever a URL parser reads it (percent-encoded,
      fullwidth, IDNA's dots), and from the text percent-decoded, as a hidden page's path
      is. Its scheme, found past any userinfo (`http://user@docs.example.com:80/…`), says
      which port is its default. Past eight places in one token where its host starts, it
      fails closed.
    - **Not covered:** a route written in plain text, not as a link or a site URL
      (`see /vault`), is served as written. A hidden page's file path still goes,
      wherever it's written.
    - **Until it's stable.** Replacing a line can change what the rest means (a fence
      gone, code is markdown), so the sweep runs again until nothing changes. Past three
      passes, every route naming nothing fails closed.
  - **A definition that goes takes its references with it.** Whatever removed any line
    of it, its references go too, text and label, in any container. Left, a reference
    shows its label as text (`> [HSM]` over `> [HSM]: …`), and a full reference its text.
    - **CommonMark says which:** a label goes when the definition CommonMark puts in
      effect for it changes or goes once the lines are replaced, so a `]:` inside a
      paragraph, which defines nothing, takes no label. Probe definitions for the labels,
      put first, find the references; an inline link whose text is the label, or the
      label in code, isn't one.
    - **Only its lines go:** the lines from a reference's first `[` to its label's `]`. A
      full reference runs from its text, which may wrap and hold brackets of its own,
      matched as they nest. Labels are matched as CommonMark matches them (case folded as
      Unicode folds it, `ß` is `SS`; runs of space; escapes; wrapped across lines).
      CommonMark confirms each one in a single parse of the whole text, with the probes
      and a token before each candidate. A reference it reads that no candidate accounts
      for takes its whole block. The tokens must change nothing CommonMark reads (with
      them taken out, the text renders as it did), or every reference takes its whole
      block. A definition of the label, or a line that looks like one, gets no token: its
      lines go.
    - **Every definition of the label goes with it,** so none takes effect in a later
      pass.
  - **A link's title goes with it.** Whatever took the lines of a link's or a definition's
    destination, a title on the lines after it goes too. Left, a hidden link's tooltip shows
    as text (`> [ref]: …` over `>   'Rotation policy'`). A title is read as CommonMark reads
    one: quoted or in parentheses, escapes aside, with no blank line inside. A definition's
    title can't have more text after it on its line, so a line like that stays: it's the
    paragraph's own text, shown with the link or without it.
  - **Every text is read once more, with its marks gone.** Marks pair on a page however far apart
    they stand and however they cross: `~a knowledge/sec~~urity/x~~.md` shows
    `knowledge/security/x.md`, and so does `**` around more than 256 characters. The sweep pairs
    marks within a bound, one kind at a time, so it missed those. And an agent is sent the markdown,
    where a mark hides nothing (`knowledge/security/in**dex.md`). So a text is also compared with
    `~`, `*`, `_`, backticks and brackets taken out of it and out of the page names alike, once
    character references and percent-encoding are decoded. It doesn't matter then how much of a run
    of marks the page takes: `___ke~~ys~~/…/x__.md` shows `_keys/…/x.md`. A URL into the repo or
    on the docs site is read so too. A `\` before a mark is read both as its escape and as a
    path's `/` (`knowledge\~security\x.md`).
    - **A `~` can be a folder's own** (`ops~old/x.md`), so a path was never read as starting after one, and
      `old~~security/x.md~~`, struck, showed the path whole. Now a hidden page's path spelled out right after
      a `~` counts, read apart from the reference it may be the end of. So does one right after a decoded
      character (but a `/`), since code and a bare URL show a reference as it's written (`old&#45;security/x.md`).
      The cost: a visible `ops~security/x.md` goes where there's a hidden `security/x.md`, and so does a visible
      `ops-security/x.md` written `ops&#45;security/x.md` or `ops%2Dsecurity/x.md`.
    - **A `_` is most often a name's own,** and between letters or digits, or escaped, it's never
      emphasis. So it's taken out only in a block where one could open emphasis and a later one close
      it, and elsewhere it's compared as written: a visible `on_call.md` is no hidden `oncall.md`. In
      such a block, a visible page whose path differs from a hidden one's only in a `_` is taken for
      the hidden one, as one that differs only in a `*`, `~`, backtick or bracket is on any line that
      holds one of those, or a character reference or escape that could be one.
    - **On a docs site at an IPv6 address,** a URL cut up by brackets isn't read, since the
      address has brackets of its own.
  - **Over-redaction is rare:** fuzzing (below) redacts about 3 in 1,000 texts that
    reach only visible pages (or repo paths outside the knowledge root). That happens with `\.` inside a markdown link (read both as
    CommonMark's escape and as raw HTML reads it), with a value broken across lines
    whose next line starts with a hidden page's file name, where markup splits a path
    that a shorter tail of resolves elsewhere, and where a visible path and a hidden one
    differ only by case or in their non-ASCII characters. Within a block, the lines above
    a hidden path can go with it (`Intro.` over `See security/x.md`): the sweep takes
    lines from where a reference could start, words back and over lines joined.
  - **Not redacted:** text the visible page's own authors wrote that mentions a hidden
    page by title or id. Nothing resolves that to a page; it's served as written.
- **`supersedes`** in `read` lists only pages the caller can see (and ids that are no
  page at all).
- **`superseded_by`** in `read` and `search`, the same list from the replaced page's side, names only pages the
  caller can see, reached only through pages they can see: a retired page's own `supersedes` leads on to the page
  that replaced it, and a hidden one leads nowhere. With none to name, the field and its note are absent: a
  reader gets of both what a repo without the pages hidden from them would give (`test/superseded.test.ts`, on
  random pages). Neither an
  id of a team's page nor the link that a team's retired page gives is in the replaced page's own text, so giving
  one taints the session with the pages named and every retired one met in looking for them, as rows for them would, and
  refuses a write to the replaced page too where its audience is another. `ui_search` doesn't give it.
  - **`replaced_by`** in `ui_page` is the same for the page's view in the web app, by title. By itself it names only pages that are
    internal or for the page's own audience, whose titles name no other team's page, reached through no other: so opening a
    page never stops a save there. `others` counts the rest of what the caller can see, and `all` names them, tainting as `superseded_by`
    does. A page they can't see is in neither: but for `supersedes`, the whole answer is that of a repo without it (the same test).
- **Mirrored pages** are read through the same redaction, so a wiki page's GitHub URL to
  a hidden repo page reads `[restricted page]` too. Links to hidden mirrored pages get
  the same fail-closed sweep, by page id: Confluence `/pages/<id>` (the editor's
  `/pages/edit-v2/<id>` too, and an id with leading zeros), `pageId=`, tiny links (padded
  with `A`s too), and Notion ids, read through markup characters (a destination shows
  `/pages/**900**` as written, on hover), in every view the sweep reads. A Confluence page is
  also read by its space and title, `/display/<space>/<title>`, on any host or none. The view with
  no marks is one of them, so a link cut up by brackets or a tiny link by any mark goes too; a tiny
  id is compared without its `_`s, as one can be a mark. Each is
  read as written and as a browser resolves the URL, since `/pages/x/../900` is page 900:
  - **In place:** dot segments resolved by the platform's URL parser (`%2e` is a dot), with
    CommonMark's escapes (`x/\.\./900`) and without them, as in an href, where `\` is a `/`.
    Then as a server reads the path it's sent, as a repo page's path is read: decoded (a `%3F`
    in it is no query), `//` merged, and resolved again (`x%2F..%2F900`, `x%2F%2F..%2F900`). A
    tiny link is read here too, its id read back, and a last `..` both ways: cut, as a
    sentence's `.`, and kept.
  - **By the sweep:** each URL in a run of text (to whitespace) is read by the platform's URL
    parser, as the pass in place reads a destination, so a relative or encoded URL that only the
    sweep reads resolves too.
    - **Where one starts:** the run's start, and just after each `?`, `#`, each of what ends a
      URL (below) in it and each opening `(`, `[` or `{` (a URL may be written in one: from just
      after it, `a/b(intranet/../wiki/…)` is the host `intranet`); inside a run of characters
      that aren't ASCII, at each of a URL (a letter, digit or mark, or one a parser maps in a
      host) after one that ends one (punctuation, a space or a symbol: `「ａcme.atlassian.net/…`,
      `ａ` being `a`, and `\u00a0übersicht.example/…`), at the first where one may start
      (`|ｉntranet/…`), and after each full stop (`。１６７７７２１６１/…`); each `//`; each special scheme
      (`http(s):`, `ws(s):`, `ftp:`), which a parser reads a host after whatever it holds; and
      each host written without a scheme (a name with a dot in it, perhaps a dot after it and a
      port, which may be empty, then a `/`: `acme.atlassian.net./`, `acme.atlassian.net:/`)
      after a quote, a bracket, a `/` or the like (`','acme.atlassian.net/…`), or, where a
      hidden page's host is an address, an address however it's written (`(167772161/…`, an IPv6
      one in brackets). A later `/` needs no start of its own: each reading resolves a URL's
      path past its first `/`, so a path from there is part of one from an earlier start.
    - **Where one ends:** the run's end; each of what ends a URL in text (a closing `)`, `]`,
      `}` or `>`, a quote, an apostrophe, a `|`, `,`, `;`, `:`, `!`, markup, a tag's `<`, an `&`
      (as a query's ends a value), a character that isn't ASCII, such as a no-break space or
      `」`); each of a sentence's dots before one; and each place another starts, and each
      character of punctuation that's no letter, digit, dot, slash, `%` or `-` just before one
      (which a path may hold too: an end there only adds a candidate), since one URL may end
      where the next begins (`…/900(//example.com/../../..)`, `…/overview/..=//…`, its last
      segment a `..`), and so after each run of characters that aren't ASCII (a letter joined to
      a mark, then a no-break space, read whole); and inside such a run, before each that ends a
      URL after one of a URL (a host's last characters, then `」` or a no-break space:
      `//192.168.100.２００」`, `//wiki.café\u00a0`).
    - **How each is read:** as a browser resolves it, a relative one against a host that names no
      page (and one with a scheme on its own too, since a page's own scheme may differ). What
      percent-encoding stands for is kept in its segment: `a%2Fb/..` climbs out of `a%2Fb`, a
      `%3F` starts no query, and a `%20` splits nothing. Then it is read as a server reads the
      path that leaves: `%2F` a `/`, `//` merged, and resolved again; and as a servlet container
      reads it (Confluence Data Center's Tomcat), each segment's `;` parameters off (`..;` is `..`).
      A host is read with its port as given, with the zeros before its digits dropped (`:0443`
      is `:443`), and with any scheme's default port dropped (`:80` against an `https:` base),
      since a page's own port may be another scheme's default (`http://intranet.corp:21/…`).
      Each reading is composed (NFC), as a title is: decoded, `Cafe%CC%81` is `Café`.
    - **A character that isn't ASCII:** the views make a run of them one SUB, which ends a URL,
      and each SUB carries the characters it stands for, decoded as the view decodes it: written
      as itself, percent-encoded, or as a reference, numeric or named, or both (`&#37;EF%BD%81`).
      A combining mark joins the letter before it, decoded or not, but never the last digit of a
      `%XX` still to decode (`%63` then U+034F is `c`, then the mark). HTML's legacy names without
      a `;` (`&ordf` is `ª`), which raw HTML's text reads but markdown and an attribute before a
      letter don't (`Rules&regulations`), are read in views of their own, beside the views that
      read them as written, where the text holds one (not `&nbsp;`, a reference with its `;` read
      first). A candidate is parsed with
      those characters, so the parser maps a host's itself (UTS #46: `ａcme`, `staﬀ`, an
      ideographic full stop for a dot, a soft hyphen for nothing), and the SUB still ends a URL
      there. A run holding one the parser maps to ASCII is read, and `could` and a host's start
      read it mapped. The parser is asked what each character maps to, once per code point, since
      NFKC misses the dots. A host is tested as decoded (`1%36%37772161`).
    - **Its host or first segment kept whole:** a URL with a host is read with that host as
      written too (its port as given, and with a default one dropped), in front of its path
      resolved: a host no parser reads (`https://bad%zzhost/…`). One that doesn't start with `/`
      is read with its first segment kept whole, so a `..` never climbs out of it: as its host
      (a URL written without its scheme, `acme.atlassian.net/../x/../wiki/…`), and as written.
      (No row needs the last, since a start follows each of what ends a URL: `Docs:wiki/…` is
      read from just after its `:`.)
    - **What that settles:**
      - a URL that holds its own closer before its `..` (`Foo_(bar)/..`, a doubled quote
        `Bob''s/..`) is read to the closer that ends it;
      - a `..` right before what ends its URL mid-run ends it there (`..|A|`);
      - a later URL's `..` doesn't climb back into an earlier one.

      Both of the first two were known gaps of the readings by run this replaced, and
      `test/mirror-view.test.ts` holds a row for each.
    - **Not settled:** a mark that composes with the letter before it is read composed, by each
      view and so by the parser (`M` then U+0301 is `Ḿ`), where a browser sends it as written: a
      tiny link whose last letter is so joined (`/x/hAM` then U+0301) isn't read as `hAM`. A known
      gap. A mark that composes with nothing (U+034F) is read after its letter.
    - **Which candidates are parsed:** each start to each end, but an end the run's end stands
      for: one at a closer that isn't markup, at a sentence's dot, where another starts or at the
      punctuation before one, or inside a run of characters that aren't ASCII, in no start's host
      or first segment, with no `/.` after it in its run and no dot segment just before it, reads
      as the run's end does with more after it. (Inside a host, more after it may change what
      host a parser reads.)
    - **Which runs are read:** only a run that holds something a parser resolves and could name a
      hidden page.
      - What a parser resolves: a dot segment, an empty segment, a default port, a port with a
        zero before it, a `;` (a servlet container's parameters: `pages;x` is `pages`), or, where a
        hidden page's host is an address, anything a host may be in (a
        run holding a `/`, or a `:` before a port or a path), since a parser may write an address
        another way (`0xa.0.0.1` and `167772161` are `10.0.0.1`).
      - What could name a hidden page: an id, a tiny link, a Notion id or `display` as written
        (each looked up by what the run holds, so a run costs the same however many of those
        pages are hidden; a tiny link's letters read as written, each joined to a mark the
        letter a server reads), or a URL's letters in order. A page with no id in its URL is
        sought one by one, by its letters, as the view itself is read for it, so that part grows
        with how many such pages are hidden (with 1,000, about 3.5× prose, which seeks each in
        each line too). For a page at an address, the letters of its path in order (no parser
        writes those another way) and an address, however written, where a host is (in the run
        as written too, where a `。` before it is no dot). For a page on a host a parser writes
        in punycode (`wiki.xn--bcher-kva.example`), which text writes as itself (`bücher`), the
        letters of its path in order and a character that isn't ASCII, and then a run holding
        one is read though nothing in it resolves. So is a run holding such a character and
        `display` where a page is read by its space and title, since each view makes a title's
        `é` a SUB, which `display` as written can't match (`/display/SEC/Café`).

      A run that holds what another held, in a view alike, is read once.
    - **The cap:** each candidate looked at costs its length and 16 characters, and parsing one
      costs 64 more, or 128 where it holds a character that isn't ASCII. Past 65,536 plus twice
      the text's length in all, each such run goes whole: the one being read when it runs out,
      and each after it, unread. Whether a host written without a scheme starts at each place in
      a run is answered from one pass over the run, backwards, so a run of such starts (letters
      each joined to a mark, each a SUB) is read once, not once from each. So the sweep stays
      linear in the text.
    - **A `<base href>`:** a destination resolved against one is read the same way.

  A page whose URL holds neither is read by that URL in two ways:
  - **In place:** compared as the URL it stands for, with escapes, character references and
    percent-encoding decoded, and parsed as a browser parses it (a default port dropped, dot
    segments resolved, a scheme-relative URL read with the page's scheme).
  - **By the sweep:** by its letters and digits from its host on, as written and as each URL in
    a run resolves (above). This over-redacts a URL that only extends one, or holds a segment of
    punctuation alone (`/.../`). A URL with fewer than 12 of them is read in place only: shorter,
    its letters would match prose.

  The passes in place are the repo pages' own:
  - **Reference definitions:** the first pass takes only a top-level one, in effect, whose
    title it reads.
  - **Links, references and anchors:** each goes in place on the same terms as for repo
    pages: where CommonMark reads a link from its `[` (or none around it), and the cut leaves
    what the sweep reads as it was. Any other stays whole for the sweep. A mirrored page's inline links are
    read as the repo sweep reads them, from the `[` their `]` pairs with, and go in place
    only where CommonMark reads that link ending at their `)` too: a link's text may hold an
    image that starts at that `[`.
  - **Everything else stays whole for the sweep:** a definition in a list item or a quote,
    an inline link whose `)` isn't read, and a tag's URL attribute (`href`, `src` and the like, read as CommonMark and a browser read the tag, in the text as written and, as for repo pages, with each line's container markers cut). The sweep takes its
    lines, from where its text starts, its title's and its references'. Rewritten in place
    instead, `- [ref]: [restricted page]` defines nothing, and `[x][ref]` shows its text.
- **Tested exhaustively:**
  - `test/acl.test.ts` walks every tool against every page and every identity, and
    fails if any serialized response contains a hidden page's id, title, path or
    description.
  - `test/acl-fuzz.test.ts` does the same on random repos (random team ACLs, links in
    every form, random `supersedes`), with each response decoded first. It also fuzzes
    redaction against CommonMark's reference parser (commonmark.js): no redacted text may
    hold a link, an `href` or `src`, or a path that reaches a hidden page, as written or
    as a browser shows commonmark.js's HTML (an HTML5 parser, domino). A link to a path
    under the knowledge root that is no page counts as reaching one. So does a link by a
    hidden page's route or stem, or to a route naming nothing, by a model of Docusaurus's
    routing written apart from `src/core` (`test/acl-oracle.ts`), on a docs site whose
    pages a slug or id moves; and a destination as a browser resolves it (WHATWG URL).
  - `scripts/fuzz-acl.ts` runs that longer: 120,000 texts as paths and URLs, and 120,000
    as routes on a docs site, 0 leaks. It fails past 0.5% over-redaction. Its texts cut paths up
    with marks too, and each is also read past every mark but `_`, as an agent reads it. A quarter of its
    forms stand in tables, some of them no table to every reader, and each cell is read on its own too.
  - `packages/ui/scripts/fuzz-page-content.ts` puts such texts in and around task lists,
    strikes, bare URLs, alerts, collapsible sections and line breaks (`<br>`), in cells too, and cuts
    hidden paths up with marks, then checks what the web app's page shows and links after redaction.
  - Every rule of the sweep fails a test when it's deleted.

## `acl` isn't confidentiality

GitHub permissions are per repository. Anyone who can read the knowledge repo can read an
`acl: security` page's markdown with `git clone`. The `acl` field controls what the MCP
server serves to agents: it reduces need-to-know exposure through agents and keeps
team-only procedures out of other teams' answers. **Confidential material belongs in a
separate repository** whose GitHub access matches its audience, served by its own
`docsworth mcp` instance.

[A guest](#guests) of a team server is the exception: they have no GitHub account, so for them `acl` is the only thing between them
and a page. They're answered by rules of their own for it.

## Writes

- **In local mode,** writes land in the folder instead ([Local mode](#local-mode-the-folders-writes)).
  What follows is GitHub mode's.
- **PRs only, but verify's records and people's comments.** `propose_edit`, `draft_page`, and `verify` on a page that
  isn't canonical, read the file at the default branch, create a new
  `docsworth/<verb>/<id>-<timestamp>` branch, commit to it with an explicit `branch` parameter,
  and open a PR. `verify` on a canonical page writes a record on `docsworth/verifications`
  instead, with no PR (Verification records, below), and a comment, or an agent's report of a problem, one commit on
  `docsworth/comments` (Comments, below). Nothing writes the default branch.
  - The GitHub contents API writes to the default branch when `branch` is omitted. The
    test fake treats any mutation without an explicit non-default branch as a violation.
  - If a step after branch creation fails, the branch is deleted.
  - **A change of several files is one commit** (a move, attachments, or a change added to an
    open PR), built with the Git Data API: a blob per file (a folder's move sends its texts in the
    tree instead), a tree, a commit. They are objects
    no ref reaches, so a failure part-way changes no branch. Then the one ref the write changes:
    a fresh `docsworth/propose/…` (or, for a folder, `docsworth/move/…`) branch created at that commit, or the caller's own PR head,
    moved fast-forward only (`force: false`). That is a `docsworth/propose/` head for
    `propose_edit`'s `pr_number`, or a `docsworth/draft/` head for `draft_page`'s. Every read is
    pinned to the commit it builds on.
    The test fake records a violation for a `PATCH` of a default branch, of a ref neither the
    flow created nor the head of an open PR the token's user opened, or without `force: false`.
- **Moving a page** (`propose_edit` with `move_to`). One PR moves the file, and everything under
  its `<stem>.assets/`, to a path under the knowledge root. The page keeps its id.
  - **The destination** is checked on the default branch, before anything is written: a safe
    alphabet, `.md`, nothing at it or at its `.assets/`, no file where a directory of it goes, and
    CODEOWNERS giving it to the page's own team. A destination a page the caller can't see holds
    is refused as "already exists", which says a file is there. Push access reads the whole
    repository, so their clone says so too (the owner's decision, 2026-12-10; a drafted page's
    number says as much, below).
  - **An `.assets/` holding a `.md` file,** a link or a submodule refuses the move, with one
    message that names nothing in it: the loader reads a `.md` there as a page, maybe one the
    caller can't see, which moving the directory whole would move.
  - **Links.** The moved page's own links, and the links to it (or its attachments) in pages
    the caller can see, are rewritten where CommonMark reads them, so each still names the same
    file with its query and fragment. Each rewritten page is read whole afterwards; if any link
    would name another file, nothing is rewritten and the move is refused, naming the link as
    the caller sees it (`[restricted page]` for one to a page they can't see). A link Docsworth
    (`decodeURI`) and a browser read as two files is refused where either moves.
  - **Pages the caller can't see are never read, written, listed or counted.** Their links to the
    old path then name no page, which redaction reads as `[restricted page]` for every reader,
    and `docsworth lint` reports. The PR body says so in the same words whether or not there are
    any (the owner's decision, 2026-12-10). So do links written as raw HTML or as docs-site
    URLs, which aren't rewritten.
  - **Taint.** The move answers to the moved page's audience. A linking page of another
    audience is rewritten anyway: only the moved page's new path goes into it, and redaction
    hides that link from exactly the readers it hid the old one from.
  - **At most 20 files,** `check_pr`'s bound, counting only pages the caller can see.
- **Moving a folder** (`ui_move_folder`, the web app's alone: agents have no such tool). Every page under
  it that the caller can see moves as above, with its attachments, and the links to them are rewritten,
  in one PR. It answers to `propose_edit`'s policy and needs push access before it says anything.
  - **A preview first.** Without `seen` it writes nothing, and says what would move and everything that
    stops it. A write carries the preview's `seen`, a digest of each page and attachment that moves or
    is rewritten, by its blob, and where it goes. Planned again at the commit it builds on, a move that
    no longer matches, or that anything stops, writes nothing and answers with the new preview.
  - **Pages the caller can't see change nothing in it.** They stay where they are, and no preview,
    refusal, count, answer or PR says so: the app and the PR say, always in the same words, that only
    pages the mover can see move. A folder of hidden pages alone answers as one that isn't there. There
    are three exceptions. Two are a single page's: a hidden page at the new path is "already exists",
    and one under a moved page's `.assets/` refuses the move, as above. The third is local mode's alone,
    on a disk that takes capitals and small letters for one name (macOS's, by default): a folder, page
    or `.assets/` directory whose new name differs from a hidden one's only by that is refused, since
    the disk can't hold both. The refusal doesn't say what is there or how it's spelled, nor does it
    where what's there is a team's; the folder is on the person's own disk, which does.
  - **Taint.** The preview names internal pages that name no team's page, and counts the rest; with `all`
    it names every page the caller can see, and taints with them. The write needs every page the session
    read to be for the audience of every page it moves or rewrites, the linking pages included, and in
    local mode a page whose verified version alone links in. Its
    answer is counts and the PR's link, so it taints nothing.
  - **CODEOWNERS** must give each page to its own team at its new path, or the move is refused, with the
    lines to add. It's read from the checkout, which must have the same one as the commit. No line it gives
    takes a page the caller can see from its team: where one line for the folder would, each page has its
    own, and nothing says whose page that is.
  - **What's committed is what was planned.** The new tree's id, which git makes from its whole content,
    is worked out before it's sent, and a tree GitHub gives another id is never committed.
  - **At most 100 files,** and `check_pr` and the lists of open PRs read a `docsworth/move/` PR up to as
    many (20 for every other kind). `check_pr` still reads every page's text on both sides, but for one
    renamed as it is whose text is the very one the checkout has for that page.
  - **In a folder,** a move changes no page's status. New files are written first and old ones removed last;
    a failure puts everything back, and a crash can leave a page in both places, which lint reports.
- **Attachments** (`propose_edit` with `attachments`). Images and PDFs go in the page's
  `<stem>.assets/` in the same commit as the text that links them, each checked before GitHub
  is asked anything:
  - **Type by its bytes:** PNG, JPEG, GIF, WebP or PDF, matching its extension. SVG and other
    markup are refused: they can carry script.
  - **Size:** 5 MiB a file, 10 a call, 10 MiB in all; strict base64; a name of lowercase letters,
    digits, `-` and `_`.
  - **No photo metadata in git:** a PNG's text and time chunks are dropped; a JPEG or WebP
    carrying EXIF, XMP or IPTC is refused (stripping a JPEG's EXIF would drop its orientation).
    Each file is walked to its end; what follows it is dropped.
  - **Linked:** each must be linked from the page as it will be; a different file already at its
    path is refused, the same bytes left alone.
  - **Audit:** the files' names, never their bytes.
- **Adding to your own PR** (`propose_edit` with `pr_number`). The change goes on the PR's head
  as one more commit, opening nothing. Only an open PR into the default branch, from this
  repository, on exactly this page's `docsworth/propose/<id>-…` branch, opened by the caller
  (GitHub's `user.login`), whose files are this page and non-`.md` files under its `.assets/` (a
  rename's source too), at most 20, and whose head's own page parses with the checkout's id,
  owner and `acl`. Every refusal is one not-found, so a PR touching a page the caller can't see,
  or another person's, can't be told from no PR.
  - **The head is read once.** Files are read at the head's sha, and the commit's parent is that
    sha; the head is read again just before the move. GitHub's ref update takes no expected
    head, so a head rewound to an ancestor in that moment would be fast-forwarded past.
  - **A lost answer isn't proof:** only a 4xx proves the move refused. After no answer or a 5xx
    the ref is read again; only our commit there is success, and anything else says the PR may
    or may not have the change.
  - **Protected fields** are held to the default branch's page after every step, whichever
    argument was given, so the PR as a whole can't change them.
- **Verify re-reads the page it verifies.** `verify` checks the page as the server's
  checkout has it: visible to the caller, owned by their team. The page on the default
  branch must have the same id, owner and `acl` (and, for a record, still be canonical; it's
  read at the branch's head, the commit the record names). If it doesn't, the tool refuses
  with nothing from that text, and says to update the checkout.
  - **It must also be the text the caller read,** for a record as for a draft's PR: byte for byte
    the `version` they send (the web app sends the one it shows), else the text their session was
    last given when they called verify. An agent sends none, so the server keeps, per session, the
    version of each page whose text it gave. Where it gave none, or left the text out because the
    page isn't citable, verify is refused: it never falls back to the checkout. A record shows
    nobody the text it vouches for, so without this a change merged between reading and verifying
    became citable unread. The refusal writes nothing and quotes nothing. Nor does it take a
    `version` over stdio: `read` gives none, so an agent's would be one it worked out from git,
    not read.
  - **What it can't tell:** whether what was sent was read, or checked. Over HTTP the `version` is the
    client's word: the web app sends the one it shows, but any client could send another. A mention of
    a page the reader can't see is shown to them as `[restricted page]`, so a change inside one is
    verified unseen. And a `read` whose answer a required audit sink then held back counts as given.
- **Sources are read with the caller's own token.** Verify reads a page's `sources`
  with the caller's token, sent only where any token goes (Credentials).
  So it learns nothing the caller can't already read.
  - A source's repository and path are shown, in the result and the PR body, only once it's
    confirmed as one a page may name, by the repository's id, which a rename keeps: in another
    repository, or in the knowledge repo and none of its pages.
  - **A page in the knowledge repo is never read or named this way.** Of that repo's files, only those outside
    `knowledge_root`, `mirror.out_dir` and `.knowledge/` count, compared in any letter case and Unicode form, and where a
    folder is a symbolic link, by where it leads too. Nor does a folder that holds one of those: that it changed could say that a hidden page did. One rule (`outsidePages`) is asked by the loader, by the repo's
    name, and by every read of GitHub, by its id. That one asks it again with the config on the default branch: where the pages
    have moved since this checkout, a folder that was plain files may hold pages. A config there that can't be read names nothing. Where a folder is a
    symbolic link there, where it leads counts too, and one that can't be followed for sure (out of the repository, round in a ring,
    or `alias/../docs`) names nothing.
  - **`read` looks at those paths again as it answers.** GitHub is asked about the files first, and the person can have left a team by the time it has
    answered. A path that's a hidden page's by then isn't given.
  - **Such a file is this repo's text, and can name its pages.** One whose path reads as a page the caller can't see isn't named,
    and what they can see of one taints as the page's own text does. `add` of such a path isn't refused for it: that would tell which
    path is a hidden page's. What's left: someone who guesses the whole path of one the page already names is told that nothing
    changed, and so that it's there.
  - Paths go into the PR body as code spans, which render nothing but their text.
  - **With no token, `docsworth verify` reads the clone** for the knowledge repo's own files (`clone-source.ts`), by the same rules:
    only what answers is another. So a page is refused by where the pages are here and by the config and links on the default branch, as
    it was last fetched. It takes only that branch's commit, never the checkout's or a local branch's, and nothing is fetched.
  - A result that reports sources taints the session, as reading the page would: what it
    says of them is the page's.
  - **An agent's `read` asks too,** of a citable page, once the caller is shown to be allowed the page: a hidden page and
    one that isn't there are refused alike, with nothing asked. It names a source that changed by the rule above, and of
    one it couldn't check says neither its name nor why. A check that fails or takes over 5 seconds never fails the `read`.
    - **It sends an agent to a file the page's team doesn't review.** Whoever can write to that repository can put
      instructions there, as anyone can on a web page an agent opens. The note says that the file's text is untrusted.
      `read` itself gives none of it.
- **Files a page names that changed since it was verified** (`ui_since_verified`) are read from the text the reader is shown, as the ones that are gone are. A
  file named only in what's hidden from them is neither named nor counted. One that's where they can't see is as one that isn't there: its path holds a hidden
  page's, or it's in a page's `.assets` folder, or in a folder under the knowledge root with no page they can see. A folder in `sources` with no other file in it is one that isn't there. So a file that moved there reads as removed, by the commit
  that took it, and nothing done to it there changes what they're told. Tests hold a repository where it moved to the same answers as one where it was deleted. No commit's
  subject or author is given: only how many, and the last one's day and id. The tab is tainted as a read of the page is, and with the teams that alone may know where a
  file is that the answer can rest on, whether or not it names it: a page's words can find a file in a team's own folder, and "none changed" then says so of that one. `docsworth stale` and `docsworth verify` redact nothing: they're run by someone with the checkout.
- **Files a page names that are gone** (`read`'s `names_gone`, `ui_gone`) are read from the text the reader is given, never from the page's file. So a
  script on a line redaction took, or in a hidden link's words, isn't named, isn't counted, and doesn't put the field there. A test holds two
  repositories that differ only in such words to the same answers.
  - A hidden page and one that isn't there are refused alike, before git is asked anything. How long it takes goes by the text shown and the repository's history.
  - A path is given from the repository's top, which can be longer than the page has it. One that's where the reader can't see is
    left out, by the rule above for files that changed: a hidden page's attachment that's gone would tell of the page. By a path alone, that
    takes a folder once named as a hidden page's file is now (`security/keys.md/run.sh`), and there its absence is one more
    difference from a repository without that page.
  - Git runs apart from the server's thread, reads a checkout only and fetches nothing. `read` waits a second at most, and git failing never fails it.
  - **What's left.** A line that redaction changed is judged only by the page's newest change. So is one with a hidden line of the very same words
    beside it in one paragraph: there, a file's absence from the list can hint at those words. `ui_gone` also says whether some reference
    couldn't be dated by its line (`undated`), which one to a file that never was can bring about, and one to a hidden page's attachment that's gone doesn't. Whether a slow repository's answer came within the
    second says that someone read the page before.
- **Naming a file a page describes** (`draft_page`'s `sources`, `propose_edit`'s `frontmatter.sources`) reads it with the caller's own
  token, and on a team server only where GitHub says the person can read its repository.
  - A repository that isn't there and one the caller can't read are refused in the same words. One of the knowledge
    repository's pages is refused by the rule above, whether or not it's there, before GitHub is asked for the file.
  - `remove` of a file the caller isn't told of, by the rule above, is refused in the words for one the page doesn't name,
    whichever it is. The list is never given or taken whole, so a change can't drop one its writer wasn't shown.
  - The names go in the page's file and the PR, where everyone who can read the knowledge repository sees them; the form
    says so. They're held to what the session may write there, as the reason is. The audit log records how many, never which.
  - Naming one, or taking one off, taints the session with the page, whatever the answer: it gives the day the page was
    verified, and whether it names a file.
  - It vouches for nothing: `last_verified` doesn't move, and the page isn't said to have been checked against the file.
- **Protected fields.** `propose_edit` refuses to change `id`, `owner_team`, `acl` or
  `last_verified`. Otherwise an agent PR could quietly move a page to another team or
  widen its audience.
- **Pages with hidden links.** On a page that links to pages the caller can't see,
  `propose_edit` takes only `edits` (no whole `body` or `content`, and no polish), so an
  edit written from the redacted view can't overwrite or drop a link it never showed.
  That's checked before anything is applied, against the page as the default branch has it, on a change to the caller's own
  open pull request too: a page that only their own text there names refuses nothing (Guesses, above). No such change may
  write `[restricted page]`, which is how that text can read when it's shown back to them: a whole new text may only keep the lines
  that have it on the pull request, as they are, whatever was redacted there. Edits still match against the real file,
  so whether an `old` string matched can reflect text inside such a link. The write
  tools need push access, which on GitHub reads the whole repository, so that reveals
  nothing the caller's own clone doesn't.
- **Frontmatter that names hidden pages.** The frontmatter can name a page the caller
  can't see where their view shows nothing of it: a `supersedes` id that `read` leaves
  out, or a link in the description or in a field `read` never shows. On such a page, as
  the default branch has it, `propose_edit` takes no whole `content`, which, written from
  that view, would drop them. A `body` keeps the frontmatter as it is, and `frontmatter`
  sets fields. Every string is read as YAML parses it, so an escape can't hide a path.
  `content` is refused, too, where the default branch's frontmatter doesn't parse:
  nothing can tell what it names.
- **Appends.** `propose_edit` with `append` adds to the end of the page as it is on the
  default branch: a change merged since the caller read it isn't overwritten, and the
  redacted view never goes back into the file.
- **Where a page's truth lives** (`source_of_truth`) can be a link, which the page's author chose, so it can name a page its
  reader can't see. It's treated as the page's own text throughout.
  - It's redacted as the body is, in `read` and in every view of the web app: the page, a PR's version, a waiting change, and an
    old version, that one by the pages of its own time too. `read` then gives no address, and the web app no link.
  - Who is shown it is tainted by the pages it names, as by the text's.
  - A change to the page is checked for its words as for the body's: they can't be written where a reader it's hidden from would see
    them. Someone it's hidden from can't replace it or take it off.
  - It holds no user name or password. Docsworth never opens it, and tells no agent to. In the web app it opens on a click, in a
    tab of its own, with its server's name shown first.
- **Frontmatter fields.** `propose_edit` with `frontmatter` sets a page's `title`, `type`,
  `status`, `review_every`, `description` or `source_of_truth` on the file as it is on the default branch. The
  caller sends values, never YAML, and gets none back:
  - `supersedes`, which can name hidden pages, stays in the file and in no answer;
  - a refusal names fields, never values or the YAML (a parser's message can quote the
    source);
  - the PR's body lists the fields' names only (and the files its writer names in `sources`);
  - the audit log records the names, not the values.

  The server reads the result back before writing it. Each field must read as given, and
  every other field as it was, so a title can't add or change another key (`acl` above all).
  `ui_page` shows the title and the description through the same redaction as the body,
  and says when either was redacted, so the form shows it read-only. Through `frontmatter`,
  a title or description that links to a page the caller can't see can't be replaced (or
  the description removed) by them: it's checked as the default branch has it.
- **New pages.** `draft_page` names the page from its title's words (the format spec, New
  pages), numbered `-2`, `-3` where the name is taken.
  - **What it replaces (`supersedes`):** an id the caller can't see is the same `not_found` as one that never was. A
    page the new one's readers couldn't see is refused, since the file and the PR would name it. Taking a team's
    page, or refusing it by name, says that it's there, so either taints the session with that team first. The PR
    names each page's owning team as code, not a mention: that would tell a team of a PR for a page it may not see.
    The web app suggests internal pages alone (`ui_link_targets`, as `[[` does on a new page), which taints nothing.
    - `propose_edit`'s `frontmatter.supersedes` holds each id it adds to the same. One to take off the list must be one the
      caller is shown: a hidden one that the default branch's page lists is refused in the words of one that isn't listed.
    - On a page still in its draft PR, the PR must be the caller's own, read as `draft_page`'s `pr_number` reads it. An id that
      isn't in it gets one `not_found`, whether it's a hidden page's or no page's. Any answer about the page marks the
      session with its audience, as reading it would. The session's taint is checked against the page as the PR has it, with
      nothing excused for what its text names. The commit is fast-forward only.
    - **A new `body` there** is held to all of that, and to one thing more: the file at the PR's head must be what this session last
      wrote, by its hash, kept in memory. So an agent never writes over a reviewer's words, or another session's, which it has no way to
      read. A page opened `verified` is refused: the person vouched for the text as it was sent.
  - **What it's close to (`similar`):** the answer and the PR's text name pages that are already there. Nobody asked for
    them, so they're held to more than a search's results:
    - Only a page the caller can see and the new page's readers can too: `internal`, or the new page's own audience, by its
      title as well as its `acl`. The PR's text is read by whoever reads that page.
    - The scores count the pages that qualify and no others. A hidden page changes no score, no order and no count, so the
      answer is the one there would be without it.
    - The answer leaves out a page that would mark the session with a team it has seen nothing of: a later write for
      everyone would be refused for a title nobody asked to see. The PR's text still names it.
  - **What still says a value that a change replaced (`propose_edit`'s `also_said_in`):** nobody asked for these pages either.
    - A change to a page with something in it that the caller isn't shown gets no such answer. That's judged by the page on the default
      branch. The text before and after the change is read as it was written, since the caller may have written both, the first in an earlier
      commit of the same pull request: redacted, it would tell them whether a page it names is there.
    - The others are the pages the caller can see, each by its text as someone on no team is shown it. Which are read, how rare a word is,
      what's found, and what counts toward the limit all come of that text alone. No work is done on any other page: which pages have a word
      is kept for each audience apart (`internal`, and each team), made of its own pages by the first look of someone who can see them, and
      never asked of the search index, which has every page in it. So the time taken doesn't tell of a hidden page either. So a hidden page changes no answer and no count, and
      neither do the words of a hidden link, even by using up the limit: whether one holds a given value can't be asked by changing a page to it.
    - Each reader's look has a limit of its own, so a page only the caller's team can see changes nothing in the PR's text.
    - The answer names what someone on only the teams whose pages the session has seen would be shown: their pages, and
      each title and line as they'd see it. That adds nothing to the session's taint. The rest are a number.
    - The PR's text names what someone on no team would be shown, by id and path, with the value as code.
  - **What counts as taken:** any page's id or path, hidden or not, on the default branch as
    well as in the checkout. So does a name an open Docsworth draft PR has: the page its branch
    is named for, and each page it adds.
  - **The leak, and why it's accepted:** a title can be aimed at a page the caller can't
    see, and the number then says a page holds that name. It never says which page: not its
    path, title or audience. Before 2026-12-19, 12 random hex digits kept even that from the
    caller.
    - **The owner accepted it** that day, as for moves: every caller who can draft can read
      every id already. On GitHub `draft_page` needs push access, which reads the whole
      repository; in team mode, the person's own write access; in local mode, the folder is
      the person's, and teams are claims.
  - **What it reads:** the default branch's pages that the checkout doesn't have as main has
    them, for their ids.
    - **Quietly:** a YAML warning on stderr would quote the line it's about, and that line can
      be a hidden page's title.
    - **Failing closed:** where it can't read them all, it refuses and names nothing.
  - **`verified`** opens the page `status: canonical`, so merging its PR makes it citable.
    - **Who may:** only a member of the owning team, checked live as `verify` checks it, and
      under `verify`'s policy.
    - **What the merger sees:** the PR's diff is the whole page, where a draft's verify PR shows
      two lines.
    - **How it's marked:** its title (`New page:`) and first line say it's citable once merged,
      and name who verified it.
    - **Local mode refuses it,** since no merge follows the write.
  - **`pr_number`** adds the page to the caller's own open draft PR. That's one whose every file
    is an added `.md` page under the knowledge root, where the checkout has none, with this
    page's owner, audience and verified-ness. Any other PR, the caller's or another's, is one
    `not_found`. A name the PR or the default branch already has is numbered past, and never named.
- **Only verify makes a page canonical, on GitHub too.** `propose_edit` refuses a change that
  makes canonical a page that isn't canonical on the default branch. It refuses it by
  `frontmatter`, `edits`, `content`, a move, or an add to an open PR, whoever calls it.
  - **Why:** it had opened such a PR for anyone with push, on any team, around verify's owner
    check.
  - **The web app's Status field** offers Canonical only on a canonical page.
  - **A PR made by hand** outside Docsworth is the repository's own review.
- **Polish.** `polish: true` adds a structural guard; see the format spec. It refuses a change of
  order only where the page states one and its clauses can be matched by their words. It is no proof
  that the steps are in the order they were, or say what they did: the PR's body names what it can't see, for the owners to check.
- **Owner-only verify.** `verify` (which renews the review date) checks membership of the
  page's owner team live, before anything is written.
- **Taint check.** Once a session has read a page whose `acl` is a team, `propose_edit`
  (and `draft_page` to create one) refuses to write into a page with a different
  audience. This closes the "read the security runbook, paste it into a public page's
  PR" path.
  - It's per session and coarse: it blocks some legitimate edits. The refusal says why,
    and the user can make the edit in a fresh session. The web app says so on opening the edit screen
    (`ui_page`'s `blocked_by`) and has a button that ends the session, here and on the server, and
    starts one. A reload doesn't: a tab keeps its session. An unsent draft isn't restored in the new one, so
    the screen has a button beside it that copies what was typed, in the session it was typed in.
  - `ui_page` also taints with each team's page that the text it shows names, the title
    and description included, in any form redaction reads (a Markdown link, an HTML
    anchor, a URL, a path), mirrored pages too. For each team the caller is on (the only
    way to see that team's pages), it asks whether the text reads differently to a reader
    without that team: one redaction per team. The pages its `supersedes` lists, which its details name, taint the same way. The listings (`list`, `search`, `stale`,
    the overview and the graph) taint with the pages they list, not with what those
    pages' titles name, as `read` taints with its page and not with what its text names.
  - **A page's own text doesn't refuse a change to that page.** Otherwise nobody on a team could edit,
    in the web app, a page that links to one of the team's: opening it was what refused the save, in a
    fresh session too. The taint a page's text gives (its body, title and description, its links, and,
    in local mode, its verified version's) holds for every *other* page. Anything else the session read,
    a list that shows a team's page included, refuses as before.
    - **What such a change may not do** is show the page's other readers words its text hides from them: a
      hidden link's label, its path, or its page's id. The server compares the page before and after, as
      each kind of reader is shown it (of the teams whose pages it names, on none, on one, on two, on all
      but one), whichever teams the caller is on by then, and refuses with the words. So a label can't be put on another team's link either, which that
      team would see. It checks a move's new place, an add to an open PR, a comment and the reason too, and
      counts words that markup splits, or an entity or a percent-encoded address spells.
    - **A file can't be checked,** so none is taken on such a page.
    - **A line that also holds a link the caller can't see** is counted as shown, all of it: what hides it
      from them may show it to others. So they can't change such a line if it holds a label of their team's too.
    - **What it can't tell:** a paraphrase, some of the words of a label of up to three, or fewer than three
      running words of a longer one, a line of it at a time where it's wrapped. Nor words the page already
      shows side by side, though a paragraph ends between them. The words are in the page's own file, and an agent that has only
      `read` the page isn't held to it. (A bare path or URL hides its whole line, so the words beside it
      are kept from those readers too.)
- **Human approval.** The Claude Code plugin never pre-approves the write tools, so
  Claude Code asks before every `propose_edit`, `verify`, `draft_page` or `report_problem` call, and shows its
  arguments, `verified` and a report's text included. Nothing reaches the default branch without a human merging the
  PR.
  - **Code-owner review** makes that human a member of the owning team when branch protection
    requires it. A free plan's private repository can't require it, so there the merger may be
    anyone with write. That's as true of a verify PR, and of a verified draft's PR.
  - **A verification record** is the exception to a review: the owner who verifies is the
    human, and the record lands on its own branch (below).

## Verification records

Verifying a canonical page writes one commit on `docsworth/verifications` and opens no PR
(the owner's decision of 2026-12-13: a verify PR needed a second team member's approval before
agents could cite the page again). What a record is and how readers combine it with
`last_verified` is in the format spec, "Verification records". What it can and can't do:

- **Never the default branch.** The write is refused, before anything is created, where the
  config or GitHub (read at the time of the write) names `docsworth/verifications` the default
  branch. The branch starts at a root commit, so it shares no history with the default branch,
  and is moved fast-forward only after (`force: false`). It isn't a `docsworth/<verb>/…` branch,
  so `check_pr` never takes it for a Docsworth PR. The test fake records a violation for a
  `PATCH` of any other branch that isn't the caller's own open PR, without `force: false`, or a
  records branch created at a commit with a parent.
- **The writer checks the verifier.** Only a member of the page's owner team, checked live,
  can write one through Docsworth, and the record names them by their authenticated login.
- **It vouches for the text at its commit, which the verifier was shown.** Where the default branch's
  page isn't the text they read, nothing is written ("Verify re-reads the page it verifies", above).
  A change merged later isn't covered, and doesn't take the date back: the page stays citable until
  its review date, on its owners' review of that change's PR, and says that it changed (below).
- **Readers trust the branch as far as push access to the repository.** A reader checks a
  record's shape, that it's the page's own, that it names the team that owns the page as the
  page states it now, and that it isn't dated after today. It can't check, offline, that the
  login it names is on that team. So **anyone with push access can forge a record** by pushing
  to the branch, naming the owning team. What that can do:
  - make an overdue page citable again, for one review period from the day it's dated (a
    record dated after today counts for nothing);
  - move a page's source pins (only pins the page's file names: a forged record can't add a
    source), which quiets `stale`'s report of a source that changed;
  - overwrite or delete a page's record, which makes the page as overdue as its file says:
    it fails closed;
  - name a commit that holds the page's present text, which takes away its "changed since it was
    verified", or an older one, which puts it there.

  What it can't: change a page's content, `acl`, owner or status, make a draft canonical, or
  reach the default branch. Before 0.8, renewing a review date took a merge to the default
  branch, so this is a weaker check than that one, chosen for the friction it removes.
- **Narrow it with a ruleset** on `docsworth/verifications`: block force pushes and deletion,
  and restrict updates to the teams that own pages (their members still verify through
  Docsworth, which pushes as them). Docsworth doesn't check that the ruleset is there.
- **ACL.** A record names a page id, which anyone who can read the repository can already
  list. Docsworth shows a record's date and verifier only with its page, after `visiblePages`.
- **Nothing is fetched to read one.** Readers read the clone's remote-tracking ref, with lazy
  fetching off (`GIT_NO_LAZY_FETCH`), and read no records in a partial clone whose git ignores
  that. After a write, the server that wrote it fetches the branch with the user's own git
  credentials, in the background. Nothing of git's or ssh's can ask the user anything: no
  terminal, an empty `GIT_ASKPASS` (so neither `core.askPass` nor `SSH_ASKPASS`), and
  `SSH_ASKPASS_REQUIRE=never`. A credential helper or an SSH agent may still ask, as it does for
  any git command. While the server runs, the fetch's process group is killed after 60 s.
- **A record is dated today.** `verify` refuses to write one when the server answers as of a
  later day (`--as-of`): readers would count it from that day for a whole review period.
- **Which remote.** Readers take the remote whose URL ends in `github.repo`'s owner and name,
  whatever its host, since an SSH alias names none: `origin` if it's one, else the first by name.
  A mirror of the same owner and name on another host, with no `origin` among them, could be the
  one read; its records are then trusted as far as push access to that mirror.

## Changed since it was verified

A citable page whose text isn't what was verified says so, to agents and people (the format spec has the rule).
It's told of from two versions of the page, and never from what the reader can't have:

- **Only with the page,** after `visiblePages`: a field of its row, an entry in `stale`, a note over it.
- **Both versions were every present reader's to see.** The version verified was `internal`, or for the audience
  the page has now. Where it was for another team, nothing is said, to anyone, that team included: that it
  changed would tell today's readers of a text kept from them. That's one rule for every reader, so it can't
  differ by who asks, and it taints a session with nothing the page itself doesn't.
- **Nothing of the versions between them:** not when the page changed, by whom, how often, or that its audience
  changed meanwhile. They're read only to find the one verified.
- **It's one fact about the page's file.** Where only a part redacted for a reader changed, they're told that the page
  changed and see no difference, as the page's history lists that commit for them.
- **What a push can put in its way.** A record's commit and path are checked as it's parsed. Git is asked for
  objects by one line each on its standard input, never as an argument, and a name with a line break isn't
  asked for; what isn't a file, or is over 1 MB, isn't read, nor more than 256 MB at once. Nothing is fetched. A
  failure is "can't be told", which `docsworth stale` counts, and never fails the read.

## Comments

A comment is one commit on `docsworth/comments`, with no PR and no review. What the
file holds is in the format spec, "Comments". What it can and can't do:

- **It changes one file on one branch.** `ui_comment` and `report_problem` take a page id, never a branch or a path. The
  branch and the file's place are constants of the code that writes the verification records' branch,
  with its guards: refused where the config or GitHub names `docsworth/comments` the default branch, a
  root commit first, then fast-forward only. The commit's message is `comment(<page id>)`, without the
  text (on a team server, then the person's `Co-authored-by`).
- **Agents never get one.** `ui_comments`, `ui_comment` and `ui_for_you` exist only on `docsworth serve`'s HTTP
  sessions. Comments aren't part of a loaded page or repo, so there's nothing for `search`,
  `list`, `stale`, `check_pr`, the session pointer or the compiler to leak, and `read` and the digest give a count and a day
  (Problem reports, below): tests put a
  comment on every page and hold each of those to the same bytes. Two limits, as for pages: a program
  that holds the `serve` token can call them, and an agent with a shell can read the branch in a
  clone, or the file in a local folder. A comment is unreviewed text: treat it so there.
- **Who may write is checked live,** as for every write: push access, the policy, and that the page's
  id, owner and audience at the default branch's head are the ones this server shows, so a stale
  checkout can't let a former owner delete comments. New text is held to the taint check. A delete, a
  resolve and a reopen carry no text, so they aren't: otherwise reading a team's comment would stop its
  author taking it back once the page is everyone's.
- **Nobody's comment is lost.** Each change is made to the file as it is at the branch's head, whose
  comment it is checked there too, and again if the head moved, three times at most. A change to a
  thread that isn't as the person saw it is refused, and the thread is then shown as it is. A file that
  doesn't parse is never written to.
- **Who sees one.** The page first, through `visiblePages`; then each comment's own audience, the page's
  when it was written; and a reply only with its thread's first comment. What's left out isn't counted,
  and its id answers as an unknown one.
- **Text that names a page the reader can't see isn't shown at all,** where a page's text would lose
  only the link: a move rewrites links in pages, not in comments, so an old path can stop reading as one.
  The pages a comment names are kept with it, each with its audience then, and the reader must see each
  now and have seen it then. A page that's gone counts as hidden. A mirrored page isn't kept, so a
  comment that names one goes by what redaction reads today. A comment whose link names a page its author
  can't see, or none, is refused with one message for both. A path written out, with no link, is refused
  only where a page is there, so it tells its author that one is: someone with push access, who can list
  the repository's files anyway. [A guest](#guests), who can't, has it taken as words.
- **The words of a page a comment is on are never sent as stored.** They may be the label of a link one
  reader can't see. For each reader, the server looks for them in the page exactly as `ui_page` redacts it
  for them, and sends words cut from that text, or `{ "gone": true }`. A property test makes pages of links,
  tables, code and images, comments on every part of them, and holds what each of four readers is sent to
  the text they were shown. What they're not told:
  - *That the words are hidden from them.* Hidden and edited away get one answer. So do words left in more
    than one place with nothing to tell which: "one of these" would give a hidden label away.
  - *The version the words were read in,* where they're gone. They're given a commit that has the page as
    it was only if the page's history lists one, redacted for them as every old version is.
  - Four hints are left. A comment newer than the page's last change can't be on words edited away, so it
    may be on hidden ones. The same goes where the page as it was is the page as it is, after a revert too:
    the link is given all the same, as leaving it out would say so itself. Someone who can edit the page could write a guess into it and see a comment
    land there; they have push access, and so can read the branch. And where a hidden label's words are
    elsewhere on the page, just once in what a reader sees, the comment shows on those.
- **The words are the server's reading, not the browser's.** What a browser sends is only looked for: in the
  page as its author is shown it, at the version they were shown. Not there, there more than once, on
  another version, over 300 characters, or over any part of a `[restricted page]`, it's refused. An agent is sent
  none of them, as no comment is, and the audit log keeps none.
- **Looking for words has a limit,** for all of one answer: about a fifth of a second of the server's time,
  or 100 comments on a page of 300 KB. Past it, the words left count as not there. Someone with push access
  could write a file, or a page, made to be slow, so the search takes the same time a character whatever
  the text. Finding the page as it was reads its history as `ui_history` does: its newest 100 commits.
- **The web app marks the words without changing the page.** It uses the browser's own highlighting, so page
  text gets no new way to be read as markup, and looks for the words in the page as drawn by the server's
  rules.
- **Taint.** Showing comments taints the tab with the page, each comment's audience and the teams its
  text names. The words they're on are the page's text, so they add the teams that text names, as reading
  the page does. So a page draws by itself only comments that add nothing to its own audience, and counts
  the rest behind a click; the overview lists internal pages' threads by itself, and its rows never
  hold a comment's text, or the words it's on. What's typed or chosen and not sent is kept in the tab for the MCP session it was typed
  in alone, as an edit's draft is: it may be pasted from a page that session read, and a new session,
  after the server restarts, holds none of that taint.
- **Naming someone reveals nothing.** The server is never asked about a login someone types, and writes a
  comment that names anyone, or no one there is, with the same answer, requests and audit event. The box
  suggests only people whose comments the page is showing, a folded thread's among them, and says one line for every login. No team is
  suggested, and naming one does nothing. The audit log never keeps who was named, nor which pages someone's
  "For you" list held: for a person on no team, a page there would say that a comment on it names them. The
  log says that they asked, and has the page once they open it.
- **What's for someone (`ui_for_you`) is told by what they can see alone.** Each page is viewed as the page view
  would show it to them: a comment whose text they can't see never says that it names them, and one on a
  hidden page isn't counted anywhere. The list draws internal pages by itself and taints with nothing, and gives for the rest
  a count and opaque marks, behind a click that taints with those pages, their comments' audiences and the
  teams their text names. As on a page, the click holds till they leave the view: asked again there, it's for
  all of it. A mark is a hash of the comment's id, and of when it was written if the
  person is shown that it names them: it changes when someone edits a comment to name them. That is how a browser remembers
  what it has shown without keeping any text, title or id, and it's kept once the comment has been on screen.
- **How much is read for a list is charged by what the reader is shown,** in the overview's open comments too:
  a text they aren't shown costs the most a comment can, whatever it says. So neither a missing row nor
  "some couldn't be read" says anything of it. Property tests change hidden text, pages and comments and hold both lists to the
  same answer. One limit is by size as stored: 512 KB a page's file, and 32 MB for one read of the whole
  branch. A page's comments past either are said not to be read, whoever wrote them.
- **A problem report is a comment,** and all of the above holds for it. What's more:
  - *An agent can write one, unreviewed.* `report_problem` is the one agent tool whose text reaches people with no
    review. It's held to the same checks, by the same code, as a person's comment: live push access and policy, the page as the default branch
    has it, the taint check, and no link to a page the person can't see. It's at most 1,000 characters,
    under the person's name, and marked as an agent's. Its description has the agent ask first, and
    `require_human_approval` has Claude Code ask on every call. No agent tool reads, edits, resolves or deletes
    one. The audit log has the page and the comment's id, never the text.
  - *An agent is told that one is open, never what it says.* Anyone with push can write a report, and its words
    would reach every agent that reads the page. So `read` gives a number and a day, both the server's
    own (a day in the shape of one), and a fixed sentence. Someone with push can make a page say that a problem is
    reported. That stops no citing, and it's seen under the page.
  - *What `read` says is the same for everyone who can see the page.* It counts only reports made for everyone or for the audience the
    page has now, open by what was done for those two. A report, reply or resolution kept for another audience moves
    neither the count nor the day, for that audience's own agents either, so it adds nothing to a session's taint. A property
    test takes away all that a reader can't see and holds the answer to the same bytes. A report that names a page
    its reader can't see is counted, as the web app shows that it's there: its text isn't looked at.
  - *In the web app, a page says that one is open from what its comments' own answer shows,* which adds nothing to the session's taint.
    A report made for a team, or that names its pages, isn't said to be there until the reader asks for the comments kept back. Of one
    whose text they can't see, the page says only that it's there.
  - *Nor does the time it takes say more.* The first `read` after the branch moves reads every page's
    comments, whichever page was asked for, and later ones none. Past 4 MB of comments in all, each `read` takes the next 4 MB in the branch's own
    order. A test counts git's calls for a page with only hidden comments and for one with none. One limit: in a local folder a page's
    file is read each time, by the person whose folder it is.
  - *Until all are read, every page gets the same answer* (`problem_unchecked`), with comments or without. So it does where git fails, where a partial
    clone lacks a file, and past 32 MB in all, which anyone with push can bring about.
  - *A page whose own file can't be read is said to be so,* to everyone who can see the page: that it has comments, whoever they're for,
    as the web app says too. Commenting never makes such a file: it's one past 512 KB or not in this version's shape, pushed by hand or by a newer
    Docsworth. The page is given all the same. `read` never fetches, and waits for nothing on GitHub because of this.
  - *`docsworth stale` prints who reported a problem and when,* from the clone, for whoever has it, and an agent with a
    shell can run it. So on GitHub what stands where a login should and can't be one is printed as `someone`: it could be
    words for an agent. A folder's names are printed with their control characters escaped.
- **Who followed a page** (`ui_followed`, `src/core/followed.ts`) lands as a comment does: the same branch, checks, policy and limit, one file of its own in `followed/`. It holds no words, so there's nothing to redact and nothing
  an agent could be made to read, and no agent's tool gives it: `test/followed.test.ts` holds what `read`, `search` and `stale` give to the same bytes before and after. It's drawn beside the page by itself, so it holds only what adds nothing to
  what the page shows: those made while the page was for everyone, or for its audience now. The hash of the page's text it's kept by is never sent, since it would confirm a guess at what redaction takes out.
  A guest is shown it as anyone on no team is, and the app says so before someone presses. They can't say it themselves: comments are all a guest writes.
- **`acl` isn't confidentiality here either.** Anyone who can clone the repository can read every
  comment, whatever its page's `acl`. The comment box says so.
- **The branch is trusted as far as push access.** Anyone with push can write a comment in someone
  else's name, or remove one, by pushing to the branch. That can't change a page, its status or review
  date, or what an agent is told but for how many problems are reported with it, and since when. Narrow it with a ruleset on `docsworth/comments*` that blocks force
  pushes and deletion (the star, since servers fetch by that pattern: a huge branch beside it would stop
  comments arriving). On a team server, let only the server's account update it: it writes everyone's.
- **A deleted comment stays in the branch's history** on GitHub. The format spec has the two commands
  that take it out. In local mode a delete is for good.
- **Nothing is fetched to read one,** and the background fetch that follows opening a page is the
  records' own: the person's git access, no prompt, and killed after 60 s. A branch or a file that can't
  be read, or that a partial clone lacks, is said to be, never shown as no comments.
- **Limits.** 4,000 characters a comment, 256 KB or 1,000 comments a page's file, and one with more isn't
  read: showing a comment with a link takes about a millisecond, whoever wrote the file. The overview reads about 1,000 open
  comments (fewer long ones), the pages last written on first, and says when that left some out: anyone
  with push can fill the branch, and a server's every reader waits while one overview is made. On a team server a person makes at most
  10 changes a minute across its repositories, since all spend one account's allowance with GitHub.

## A folder's hidden history (local mode outside git)

A folder outside git keeps its history in `.knowledge/git` (`docs/format-spec.md`, "History
without git"). It is git run on a directory anyone who can write the folder can also write, so it
is checked for anything that could send git elsewhere or run something before it's used, and what
git could run is pinned off for every call.

- **None of the person's git config is read.** Every call runs with `GIT_CONFIG_NOSYSTEM=1`,
  `GIT_CONFIG_GLOBAL=/dev/null` and no `GIT_CONFIG_PARAMETERS` passed down, so no filter,
  fsmonitor or hook of theirs runs. Its formats are pinned (`GIT_DEFAULT_HASH=sha1`,
  `GIT_DEFAULT_REF_FORMAT=files`, `--object-format=sha1`), whatever the environment or a later
  git's defaults would choose.
- **Never inside a repository.** A folder with a `.git` above its real path (a link into a
  checkout is in that checkout), readable or not, with commits or not, never gets a store: it would
  write the repository's working tree.
- **What git could run is pinned off at command-line scope,** which a store's config can't
  override: `core.fsmonitor` and `core.hooksPath` on every call, `log.showSignature` on every
  read, and blame runs with `--no-textconv`. History runs no diff driver, pager or filter.
- **Nothing redirects git.** At the start of each history read and each snapshot, and again just
  before a snapshot moves the branch:
  - `.knowledge` and the store are real directories, and the store resolves inside the folder;
  - it holds no `commondir`, `gitdir`, alternates, grafts, `shallow` or `logs` (git appends to a
    reflog through a link, whatever the config says);
  - there's no link at its config, `HEAD`, the refs, `objects` or anything in `objects`;
  - its config holds only what `git init` and Docsworth wrote, with the marker
    `docsworth.store = 1`, so a repository's `.git` copied in is refused;
  - `refs` holds only `heads/main` and init's empty `tags/`, `main` names its commit directly
    (never `ref: ...`), and the branch moves with `update-ref --no-deref`, so no ref git writes can
    lead elsewhere;
  - each of those, and every object (listed by its directory entry's type), is the file or
    directory Docsworth made, not a FIFO, a socket or a device: one of those where git or Docsworth
    reads would stop it, and a stop in Docsworth's own read would stop the whole server;
  - every file of the store Docsworth reads (`HEAD`, `config`, the branch, its cache,
    `.knowledge/.gitignore`) is read as a page file is: a regular file, capped, never through a
    link or waiting on a FIFO.

  Then git itself must name the store as both its git directory and its common one. Any git call on
  the store that runs past a minute is killed, so a git stopped by something no check saw fails its
  snapshot and lets go of the lock, rather than hold it, and the reads behind it. The store is made
  whole in a directory of its own (`git.tmp-*`), then renamed into place, so one cut short is never
  there to be refused.
- **git never reads the folder's files.** Each file is opened once, through a descriptor that
  refuses a link and doesn't wait on a FIFO (`O_NOFOLLOW | O_NONBLOCK`), and must be the file the
  walk saw (device and inode), or the snapshot isn't made. An attachment over the limit is stat'ed,
  never read. Docsworth writes each blob into the store itself. Each directory the walk lists must
  still resolve inside the folder once listed.
- **No page is left out.** `update-index` skips a path it won't keep (`git~1/`, say) with a
  warning and status 0, so each new tree is listed and must hold every file; otherwise no snapshot
  is made. A page missing from history would hide what its audience was then.
- **What a reader is told is never git's or the system's words,** which can name a page they
  can't see: a failed snapshot says only that history is as of its last one, and the detail goes to
  the server's log. A refused store's reason names the store, never a page.
- **What history names comes from what's there now, or from a snapshot read through the ACL.**
  The attachments a page's history says aren't kept are listed from that page's own `.assets/` on
  disk at read time, never from a snapshot's record, which may be another page's.
- **No index is trusted.** History reads the store's trees (`ls-tree`), and what changed on disk
  since a version is read from the disk itself, never from whether a snapshot ran. If that read
  fails, the side is withheld.
- **The lock.** One process changes the folder at a time, under `.knowledge/write.lock` (created
  with `O_EXCL`, which doesn't follow a link, and read as a page file is: a regular file of a few
  KB, never through a link, never waiting on a FIFO, which would stop the whole server). It's never taken over, by age or otherwise: both
  automatic schemes reviewed let two writers in. Release checks the holder's token, and
  `docsworth unlock` removes a lock only once its process is gone, under a guard of its own that
  serializes unlocks; `--force` is the person's override, for another host's lock, one that can't
  be read, or a process number reused. Only a writer at work here is waited for: a holder that's
  gone, one on another computer, or a lock that can't be read is said at once, and the page's
  history says so. What the lock can't
  stop: another program (an editor) writing a page at the same moment.
- **What these checks can't do.** Every check is of the folder as it is when it runs. Someone
  else who can write the folder (a shared or synced folder, another user on a group-writable one)
  and changes the store, or swaps a directory for a link, in the moment between a check and the git
  call or read after it isn't stopped by the checks alone: only by the pins above, and by the
  inode and per-directory checks, which narrow that window but can't close it. Closing it would take
  keeping the store outside the folder (the spec's Q4 alternative, not chosen).
- **Accepted:** a person who can write the folder can rewrite its history. The store is a record
  for the folder's own reader, not evidence against them.

## Local mode: the folder's writes

In local mode the folder is the person's own: filesystem access is the authority, and nothing in
Docsworth stands between the person and their files. What it guards is what agents are given and
what they can change.

- **Teams are claims, from the person's own file.** `$XDG_CONFIG_HOME/docsworth/local.yaml`
  names the person and the teams they're on for each folder, by real path. It is never read from
  the folder, so a folder someone sent (a clone, an archive) can't unhide its own team pages to
  that person's agents. Anyone who can edit the file can claim any team: in local mode `acl`
  decides what agents and the web app are shown, not who can read the files.
- **An agent's change isn't cited until a person verifies it.** On GitHub a person on the owning
  team merging the PR stands between an agent's text and a citation. Locally no one merges, so a
  write that changes a canonical page makes it a draft in the same write, and the citation gate
  cites only canonical pages. Only verify makes a page canonical (`draft_page`'s `verified` is
  refused here, as `propose_edit`'s `status: canonical` is), and on
  `docsworth mcp` (the agents' surface) verify writes nothing: it makes the checks a person's
  would, then gives the agent the page's address in the web app, and a command, to pass on. The
  address holds no token, and the audit log records the call as `needs_person`, never as a
  verification. Verifying is the web app's, or `docsworth verify`'s, which the person runs on
  their own files. It isn't an MCP prompt (elicitation), whose answer a client's hook can give with no person,
  and which a terminal shows cut short. In the web app it needs the owning team among the person's
  teams, and the version of the page they were shown (its file, and each of its attachments by
  path and content), so what an agent saved after the person opened the page, an attachment the
  page already linked to included, can't be made canonical without being seen.
- **The verified version stays cited meanwhile, and only it.** The write that makes a canonical
  page a draft keeps the bytes it read, which a person had made canonical, at
  `.knowledge/verified/<id>.md`, and agents are answered from that copy while the file is a
  draft. The copy only ever holds text a person verified: the write keeps what it read, never what
  the agent sent, and a move rewrites only its links. It's served only while the file says
  `draft`, and only a copy that says `canonical` with the file's `id`, `owner_team` and `acl`, so a
  page narrowed or reassigned by hand since isn't answered with the copy's text, and anything that
  doesn't hold (a copy lost, a link, a load that saw the folder change while it read) leaves the
  page a draft, excluded: closed. Who may see the page is decided on the file before the copy is
  looked at, so a hidden page with a change waiting reads as an unknown one, and the copy's text is
  redacted as the page's would be. Copies are read, written and removed only through directories of
  the folder's own, never through a link. The copy and the page land in one locked write, ordered
  so a stop part-way never leaves agent text cited or a copy read from where it no longer is.
  Accepted: an agent that can write the folder's files directly could write a copy, as it could
  already write a page as `canonical`; local mode trusts the person's tools.
- **Discard puts back only what a person verified.** It exists on the web app's sessions in local
  mode alone (not on `docsworth mcp`, nor in GitHub mode, and the service refuses it on stdio),
  answers to `verify`'s policy, and needs the owning team, as verify does. It writes the copy's
  bytes back over the page only at the versions the person was shown, the file's and the copy's,
  and, under the folder's lock, only a copy agents would be answered from (canonical, with the
  file's `id`, `owner_team` and `acl`). The write removes that copy and no other: one changed
  before or during the write refuses it, and the page is put back. The web app's view of the
  change is a history's: each side redacted for the reader by the same code, tainting the tab
  with what it shows.
- **Every check a write makes on GitHub, it makes locally,** in the same order, with the same
  refusals: the policy, the id (a hidden page reads as unknown), the protected fields, the taint
  check, the polish guard, the move and attachment checks.
- **On disk.** Each write holds the folder's lock (`.knowledge/write.lock`, never taken over).
  - **The path:** no segment from the folder down may be a symbolic link, and the deepest that
    exists must be inside the knowledge root by its real path. A knowledge root that is itself a
    link can't be written.
  - **The page must still be the page resolved:** its file is read and must parse with the same
    id, owner and audience, before the change is applied, as on GitHub.
  - **Compare, then rename.** A file is written beside the original and renamed over it, only if
    the original still holds the bytes the change was made from; a new file is linked into place,
    which fails if one is there. A change of several files checks every path it writes, and every
    file it read, against what it read (a path read twice must read the same), writes them in order, and on a failure puts back what it wrote, each file only
    if it still holds this write's bytes, naming any it couldn't.
  - **What's left.** The lock keeps Docsworth's own processes apart, not other programs: an editor
    that saves between the compare and the rename is overwritten. A folder on a network or synced
    drive (Dropbox, iCloud) may rename and lock unpredictably, and isn't supported beyond the
    compare.
- **In a git checkout** a write changes the work tree only: Docsworth runs no git command that
  changes the repository (nothing staged, committed or pushed).
- **History** of a folder outside git is its hidden store (above): a snapshot before each write,
  as an outside edit, and one of the write, by the local person. A snapshot that fails is logged,
  never returned to the caller, as its words can name a page's path.

## The local server (`docsworth serve`)

`docsworth serve` gives the web app and the browser extension the same MCP server agents
get, over HTTP. It runs as the user, on their machine, with their identity: there is still
no hosted service.

- **Who can reach it.** It listens on `127.0.0.1` only. Every request must name it as
  `127.0.0.1:<port>` or `localhost:<port>` in `Host`, which a DNS-rebound page can't. A
  browser request's `Origin` must be the server itself, the Docsworth extension (its id is
  fixed by the public key in its manifest), or a `chrome-extension://<id>` given with
  `--allow-extension`; only those get CORS headers, and a preflight is answered only after
  both checks.
  - **What `Origin` can't stop.** It turns away other sites, and extensions that don't
    forge it. An extension with `declarativeNetRequest` can set any `Origin` on its own
    requests (tested in a real Chrome, 2026-11-25), so against such an extension only the
    token stands.
- **The token.** `/mcp` needs a bearer token, compared in constant time. There are no
  cookies, so nothing a browser attaches on its own authorizes a request, and another site
  can't make one on the user's behalf. The token lives in the user's state directory
  (`$XDG_STATE_HOME/docsworth/<repo>-<hash>/serve-token`): a 0700 directory that isn't a
  symlink, a 0600 file read without following links and refused if others can read it,
  written atomically. `--rotate-token` replaces it.
- **How a tab gets the token, and where it's kept.** The browser keeps the token in local
  storage, on the server's origin (`http://127.0.0.1:<port>`), so every tab, and the browser
  after a restart, starts connected: a person connects once per browser (the owner's decision,
  2026-12-13).
  - **Each tab** keeps its own MCP sessions and drafts, and the token as a marker of what they
    belong to, in session storage. Taint stays per tab, and page text never reaches storage
    that outlives the tab. A tab never starts from its own marker, only from the browser.
  - **A token a tab got itself** (one of the ways below) is kept in the browser; one a tab read
    from the browser is only used, never written back. So a tab acting on another tab's late
    `storage` event can't put back a token that tab removed.
  - **Tabs follow each other** through the `storage` event, reading the browser as it is then: a
    tab on the connect screen connects when the browser holds a token; a connected tab shows the
    connect screen when it holds none.
  - **A refused token** (a rotated one, or another server on the port) shows the connect screen.
    Nothing is removed: the next Connect replaces it, and local storage has no lock across tabs
    for a removal to race.
  - **Disconnect this browser,** in the app's Settings, closes the tab's MCP session and
    forgets the token in the browser and in that tab, with the tab's sessions and drafts, and the
    pages this browser remembers (The web app, below), every repository's; other
    tabs go to the connect screen. It forgets; it doesn't revoke. Rotating the token
    (`--rotate-token`) revokes it everywhere.
  - **What keeping it past the tab exposes:**
    - **Programs running as the user, unsandboxed:** nothing new. They can read the token file.
    - **Extensions with access to 127.0.0.1:<port>:** they could already read it from a
      connected tab, or script one; now they can read it with no connected tab open.
    - **Whatever serves the origin:** when the server isn't running (stopped, crashed, before
      login), a program under another account, or a sandboxed one that can't read the token
      file, can bind 127.0.0.1:<port>. When the person then opens a bookmark of the app, that
      program's page is the app's origin and reads the stored token. With the token in session
      storage, a new tab had nothing to read. No check in the app can stop this, since the
      impostor serves its own script. The extension's Connect opens that address too, in a
      background tab, when the extension keeps no token (The browser extension, below). The
      token the extension keeps isn't exposed this way: it proves the server before sending
      it (The proof, below). A page that's open as the server stops is exposed too: its next call
      carries the token to whatever took the port. **The login service on macOS closes this while
      it's loaded** (The port stays taken, below); `docsworth serve` in a terminal doesn't, and
      neither does the service on Linux.
    - **The Docsworth extension,** when its Connect opens the app at `#extension`: the tab
      sends the token to the extension's fixed id, once (The browser extension, below).
    - **Not exposed:** the browser's history, and Chrome sync, which doesn't sync local storage.

  A tab gets the token three ways:
  - **The printed link.** The URL `serve` prints carries the token in its fragment, which
    browsers never send to a server. The app moves it to the browser's storage, and out of the
    address bar and the tab's history. The browser's own history database still keeps the
    visited URL, fragment and all, where an extension with the `history` permission can read
    it and history sync can upload it. A copied link also passes through the clipboard, and
    clipboard managers and Universal Clipboard with it.
  - **The link serve opens.** On macOS, serve opens a link itself in the default browser,
    when all of these hold: it was started in a terminal, the web app is built, it isn't an
    SSH session (`SSH_CONNECTION`, `SSH_TTY`) or CI, `BROWSER` isn't `none`, and `--no-open`
    wasn't given.
    - **The link carries a single-use code**, `http://127.0.0.1:<port>/#c=<code>`, never the
      token. The code is 16 random bytes, issued when serve opens the link, valid for 60 s and
      claimable once. At most one is outstanding.
    - **It goes to osascript's `open location`**, the script on stdin, never in a command
      line.
    - **The tab trades it.** It strips the code from the address bar and trades it for the
      token at `POST /connect`, so what reaches the browser's history is a code already used.
      If the claim fails, a token the browser already keeps still works; without one, the tab
      shows the connect screen.
  - **Connect, or a paste.** A tab without a working token shows a connect screen: Connect
    (pairing, below), and a field that takes the printed link, the line it's in, or the token.
    - **It connects the tab in place** and navigates nowhere, so no token enters history.
    - **A link for another port** gets that server's bare address, without its token.
    - **The field** is plain text, unnamed and opted out of password managers, so no
      browser offers to save the token, and it is cleared once read.
- **`/connect`.** It needs no token.
  - **What it takes.** The request must name serve in `Host`, and carry an `Origin` that is
    present and serve's own (`http://127.0.0.1:<port>` or `http://localhost:<port>`): not an
    extension, not another site. Its body is at most 1 KB, arriving within 5 s.
  - **What it answers.** An unknown, expired or used code gets the same 404. Nothing it
    answers is cached, and nothing carries CORS headers, so no other origin can read an
    answer. A refused request doesn't use the code up.
  - **What it prints.** serve says when the link it opened was claimed, and when a used code
    comes back. Reopening the link from the browser's history does that; so does something
    else claiming it first, which the tab serve opened would show as expired.
  - **What remains.** A program that can reach 127.0.0.1 and set any `Origin` could claim a
    code it learned within its minute: a local process, or an extension with
    `declarativeNetRequest` and access to 127.0.0.1. The code reaches only osascript's stdin
    and the browser, and such a program could already read the token from the page. If it
    wins, the opened tab shows the expired screen, and serve prints the "used again" line.
  - **Where the conditions miss.** A shell in a tmux or screen session started before an SSH
    login has no `SSH_*` variables, so serve run there opens the tab on the Mac's own screen:
    the same user's session, which can read the token file anyway. And the minute runs from
    when serve opens the link, so a browser that takes longer (a profile picker left waiting)
    shows the expired screen, and the printed link still works.
- **Pairing the extension, or a browser.** The extension gets the token without anyone pasting
  it, and so does the web app in a browser that has none, through its **Connect** button:
  - **The routes.** `POST /pair`, `/pair/status`, `/pair/cancel` and `/pair/prove` need no
    token. Their `Origin` must be present and be the Docsworth extension's, one given with
    `--allow-extension`, or this server's own pages (`http://127.0.0.1:<port>`,
    `http://localhost:<port>`); their bodies are at most 1 KB, arriving within 5 s; nothing they
    answer is cached. Only an extension gets CORS headers: the server's own pages are its own
    origin.
  - **The dialog.** `POST /pair` makes serve show a native macOS dialog, through
    `/usr/bin/osascript` with the script on its stdin, never in a command line (another
    account can read those). It has Allow and Not now, and nothing to type (the owner's
    decision, 2026-12-13). Not now is its default and cancel button, so Return and Escape
    decline, and Allow takes a click. Approval is read only from osascript's output: exactly
    Allow, and not given up; an answer in any other shape fails. No route, flag or environment
    variable approves. Off macOS, `POST /pair` answers 503; on a Mac with no display, the
    request ends `failed`. Either way the extension falls back to pasting the link, and a tab
    to `docsworth open` or a pasted link.
  - **What the dialog says.** It names what asked, by the `Origin` the request claimed:
    "Docsworth in your browser" for the server's own pages, "The Docsworth browser extension"
    for an extension. It says to click Allow only after clicking Connect. It names what the
    token reaches: the repo, for `serve <dir>`; for the login service, Docsworth and how many
    repositories, naming three. Nothing from the request reaches the script but the choice
    between those two fixed names, and each repo's name passes through a sanitizer.
  - **The code.** `POST /pair` still answers with a 4-character code, so an extension built
    when the dialog asked for one still pairs. Nothing checks it, and the current clients
    ignore it.
  - **Limits.** One request at a time. After three requests in a row end without approval,
    pairing pauses for 10 minutes; pasting still works.
  - **The token** goes once, to whoever polls with the request's id: 128 random bits, sent
    only in request bodies, and only to the extension or the tab that asked.
  - **Who can't pair without a person clicking Allow:** websites, which the `Origin` check turns
    away before any dialog; browser extensions, since none can click a native dialog; programs
    under another account, or sandboxed without the Accessibility permission.
  - **What remains.** Some requesters can raise the dialog and hope for a click: an extension
    that forges the Docsworth extension's `Origin` or the server's own, or a program under
    another account, or sandboxed, that can reach 127.0.0.1. The dialog names what the request
    claimed, which such a requester can claim too. Before 2026-12-13 the person also had to type
    a code the requester showed, which such a requester then had to show somewhere convincing;
    now a click meant for something else pairs it. What still stands: Not now is the default,
    three unapproved ends pause pairing, every step is audited with the claimed `Origin`, and
    a browser connects once, so the dialog is rare enough to notice. At the moment of Connect
    the extension holds no secret, so it trusts whatever answers on the port then, as a pasted
    link is trusted.
  - **Keystrokes can reach Allow.** With macOS keyboard navigation turned on, Tab Tab Space
    and Shift-Tab Space each pressed Allow (recorded on macOS 27), and a dialog can have
    focus behind a full-screen window. Without a code to type, keystrokes meant for another
    window that land there pair the requester. The owner accepted this on 2026-12-13.
- **The proof.** Before every request that carries the token, the extension sends a fresh
  32-byte nonce to `/pair/prove` and checks the answer: HMAC-SHA256, keyed with the token,
  over `docsworth-serve-proof:v1:127.0.0.1:<port>:<nonce>`. Only a server that holds the
  token, for the port the extension is talking to, passes. A program that took the port
  while serve was stopped, or one relaying to a serve on another port, gets nothing. The
  extension talks only to `127.0.0.1`: `localhost` becomes `127.0.0.1`, and any other name
  is refused, so the port it proves for is the one it connects to.
- **What the page may do.** Every response carries `Content-Security-Policy:
  default-src 'self'` (no inline script, no external connections, no framing, no forms),
  `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. The static files
  hold no data.
- **Sessions.** Each tab or extension gets its own MCP session with its own service, so the
  taint check is per tab. A session that saw a team page anywhere, the graph included,
  can't write into a broader page; a fresh session can. At most 16 sessions; idle ones
  close after a day. Not sooner: a phone sleeps for hours with a page open, and what someone
  wrote on it can be sent only in the session that knows what they had read. A closed tab
  never tells the server, so a full server makes room
  for a new one by closing the session idle longest, never one with a request in flight.
  All sessions share one load of the repo; taint is each session's own.
- **The same rules.** The tools are the stdio server's, plus the web app's views, which exist
  only on HTTP sessions: `ui_capabilities`, `ui_overview`, `ui_graph`, `ui_tree`, `ui_titles`, `ui_pages`,
  `ui_filters`, `ui_backlinks`, `ui_related`, `ui_folder`, `ui_link_check` and `ui_templates` answer to the `list` policy; `ui_page`, `ui_byline`, `ui_links_out`,
  `ui_history`, `ui_gone`, `ui_since_verified`, `ui_sources`, `ui_source_change`, `ui_attachment`, `ui_pr_page` and `ui_comments`, a page's own, to `read`, as do `ui_tasks`, `ui_dead_links`, `ui_source_changes`, `ui_my_changes` and `ui_for_you`;
  `ui_copy_links`, part of sending a page, to `draft_page`; `ui_restore` and `ui_move_folder` to `propose_edit`; and `ui_comment` and `ui_followed` to `comment`, as agents' `report_problem` does. They work over `visiblePages(identity)`, resolve an id
  so a hidden one reads like an unknown one, and are audited at the JSON-RPC boundary like every
  tool: a required audit sink that fails withholds their answer. People's search, `ui_search`,
  is HTTP-only too and answers to the `search`
  policy: `search`'s ACL and citation gate, plus the last word completed as it's typed, one
  typo forgiven and quoted phrases, which agents never get (their `search` answers as it
  did, held to recorded answers by a test). A completion or correction is drawn only from
  words in pages the caller can see, so a hidden page's vocabulary neither appears nor
  crowds a visible word out, and a word as typed is marked only if a visible page holds it.
  In both searches, a name in capitals (`DiskFull`) is looked for as its words where none of the pages searched has it
  whole, all of them pages the caller can see; and an address or a path is read over the caller's pages alone, since a hidden
  page, or one that didn't load, can have the route of a page they see. A file's path is looked for in those pages' `sources` and text as
  the caller is shown them, so a path that's redacted for them puts no page first. A page's own folder may have a file at that path, which
  the page then means: where a page the caller can't see is beside that file, it's answered as if the file weren't there. So a hidden page changes none of the three
  (`test/search-names.test.ts`).
  `ui_search` returns no score; its order, like `search`'s, still weighs words by how many pages of
  every audience hold them (IDF). Where nothing matched, it says how many pages the caller can see would have, with
  drafts let in or without the filters: a count, as `total` is, so it taints nothing. The graph has no edge to a hidden page; `has_restricted_links` says a page
  has one exactly as `read` shows a placeholder for it. The editor's `ui_link_targets`, the pages its `[[`
  offers, lists only visible pages that every reader of the edited page can see as well:
  internal ones and that page's own audience (internal only for a new page, whose audience
  can still change). It leaves out a page whose title, as the caller sees it, names a page
  outside those audiences. A suggestion's title is written into the page as its link's text,
  for all its readers, and showing a title taints the tab, which would refuse the PR on a page
  of another audience. So it taints with nothing the edited page didn't already. A link to any
  other page can still be typed by hand, and shows its readers the placeholder. `ui_titles` gives the
  titles and paths of the pages a browser remembers by id, or of every page for the tree's filter.
  An id the caller can't see and one that never was are both absent from its answer, with nothing
  counted. It taints with what it returns, and takes `ui_tree`'s filter, internal pages and one
  audience: every list the app draws by itself asks with it, so drawing one never stops the reader
  editing the page they're on. The rest is a click, which counts as reading them. The editor's
  `ui_page_prs`, answering to `read` as `check_pr` does, lists the open Docsworth PRs that change
  a page the caller can see: Docsworth's by `check_pr`'s own test of a PR's shape and file count,
  and changing the page by one of the PR's own files, never by its branch name. Each is said by
  number, link, kind, opener and date: no title, branch or other file, which could name a page
  the caller can't see. A verify PR also says whether it's `outdated`, as `check_pr` does, from
  blob ids alone, and only for a PR that changes this page and nothing else: one of any other
  shape is outdated with none of its other files read. A hidden id is refused as an unknown one
  before GitHub is asked, and the answer taints with that page alone. The overview also counts the files
  under the knowledge root that aren't valid pages, whatever their audience, and names
  none of them: a count, so a person knows something is missing and runs `docsworth lint`.
  Anyone this server answers can read the repository's files anyway (the owner's decision,
  2026-11-12), but [a guest](#guests), who isn't told.
- **What a reader takes from a page.** The page view's More copies its link, copies or saves its
  Markdown, and prints it. Each is built in the browser from the `ui_page` answer already on
  screen, so it holds what this reader was shown, `[restricted page]` for a hidden link
  included, and asks the server for nothing. The link is made of the page's id, never of the address
  bar, so it can't carry a token or an invite; whoever opens it is held to their own access. For a
  team's page the app says which team it's for. What a reader then does with the text is theirs, as
  it is for a page they select and copy.
- **Making a copy.** "Make a copy" is `draft_page`, and widens nothing: Capture reads the source with
  `ui_page` in the session that sends the copy, wherever its address came from, so the taint check
  refuses a copy for any audience but the source's, and an id the reader can't see is an unknown
  one. A text holding `[restricted page]` isn't sent. `ui_copy_links` writes the copy's relative
  links for the folder it lands in. It's given the text and the path it was read at, reads no page
  and no file, and answers with that text, so it says nothing about what exists.
- **A team's own page templates.** `ui_templates` gives Capture the repository's
  `.knowledge/templates/`. They aren't pages, so they have no `acl`, and no tool gives an agent one.
  Everyone is given the same ones: a template is offered only if its title and text read the same to
  a person on no team (nothing in them would be redacted), and its `dir` isn't one whose pages are all
  restricted. So offering them needs no redaction, says nothing of a hidden page, and taints
  nothing. They're read through no symbolic link, 16 KB and 50 of them at most. A template is text: it
  reaches the editor as text, the preview through the renderer every page goes through, and the
  repository only as a page `draft_page` checks as any other. `lint` says why one isn't offered, except
  for a link to a restricted mirrored page, which only a server that serves the mirror knows of.
- **Attachments, and your PR's version.** `ui_attachment` serves an image or PDF a page links
  to, answering to the `read` policy:
  - only a destination in the page as the caller is shown it (redacted), so nothing is fetched
    that the page doesn't show;
  - only an allowed type, under the knowledge root, outside dot directories, read from the
    checkout through no symbolic link below the root;
  - only where every page it sits beside is one the caller can see: the pages in its directory,
    and the page whose `<stem>.assets/` it's in. A page there that didn't load counts as hidden.

  Every refusal before the bytes is one not-found, the same for a missing file and a hidden one.
  It taints with the page and those beside it. A link into a hidden page's `<stem>.assets/` (or
  that of a page that didn't load) names that page, so redaction takes it as a link to the page,
  in every form the link check reads (relative, root-relative, encoded, a definition, HTML, a URL
  into the repository on GitHub). A visible page's attachments, and an `.assets/` with no page,
  stay as written (the owner's decision, 2026-12-11: shown as written, such a link would name the
  hidden page's file to anyone reading the linking page). With `pr_number`, `ui_attachment` serves the file
  as the caller's own open PR has it, for the editor's version of that PR: the same checks as
  adding to that PR come first (one not-found for any PR that isn't theirs), then the destination
  must be in the head's page as the caller is shown it, and the bytes come from the head's tree, a
  file (no link, no submodule), held to the same cap and type. `ui_pr_page` shows a page as the caller's own open
  PR has it, under the same checks as adding to that PR, the head's own page among them, before
  anything is shown or tainted. `/mcp` takes requests up to 16 MiB, for uploads.
- **The web app.** The browser keeps the token in local storage (How a tab gets the token,
  above); each tab keeps its MCP session id in its own session storage. Where the browser blocks
  either storage, it's kept in memory, and the tab works until it's reloaded.
  It also remembers the last 20 pages opened here, and up to 100 starred and 100 watched ones, in
  local storage: their ids and, for a watched page, the version last opened (a hash), never a title, a
  path or any page text. For "For you" it keeps the marks of the last 2,000 comments it showed that others wrote (Comments, below): hashes,
  no text and no page. For up to 20 pages being worked through, it keeps which steps are ticked, by number, with a 53-bit hash
  of the page's text as this reader was shown it: another text's steps are others, so they start again. Titles come from the server each time they're shown (`ui_titles`), so a page
  the person can't see any more simply isn't in the list. There's one entry per repository and, on
  a team server, per person, by GitHub account id. An entry that isn't in this form reads as empty;
  Disconnect deletes them all, and where the browser can't keep the token it keeps none. A person whose
  access is revoked leaves theirs in the browser until someone disconnects it: ids and marks, no titles.
  **What the page says of itself,** for the Mac app whose window shows it, is on its `<html>` element:
  whether it's connected, or why not, and the title of the page on screen, which goes when the page does.
  The title is never in `document.title`, which a browser writes to its history on disk. Disconnect leaves
  one mark in local storage, that someone disconnected this browser and nothing more, until it's connected
  again, so no other tab, and not the app, connects it again by itself.
  The edit and capture screens keep an unsent change there too, as a draft per page, so a reload
  doesn't lose it: never in local storage, which outlives the tab. A new token drops every draft.
  A draft is offered back only in the MCP session it was kept in (a reload keeps the session). An edit's
  keeps the page's text it was made from too, as its difference from what was typed, with a fingerprint
  that proves it. Where the page has changed since, what changed is joined with what was typed (below), but
  only for the same audience, or where the page was everyone's then: what was typed on a team's page isn't
  shown once the page isn't that team's. One that had no room to keep the page's text can only be copied, on
  the same terms. Otherwise it can only be discarded, and none of its text is shown: a new session (the last one expired, or the server restarted) holds none of the old
  one's taint, which would have refused a PR carrying what was pasted then. So that idling
  doesn't end it, a screen holding unsent changes pings its session every 10 minutes (an MCP
  ping: no tool runs, nothing is audited). A draft opened as a PR, or cancelled, is removed.
  A tab duplicated from it, or opened from it, starts with a copy of that storage, and so
  shares its session and its taint: that is stricter, never looser. When the server no longer
  knows a tab's session (idle for a day, reclaimed for another tab, or restarted), the tab doesn't carry on in a new
  one, which would hold none of its taint: every call, a write included, is refused until the
  page reloads and reads its views again. A tab come back to asks whether its session is still
  there (a ping, sent again for about a minute while no answer comes), and reloads at once if it isn't and nothing
  unsent is in it. The one exception is a reloaded tab whose kept
  session had expired, which has shown nothing yet. A token pasted into the connect screen
  starts a new session too: the app starts again from nothing, as a reload does.
  **Where a page changes while someone edits it,** the edit screen asks `ui_page` for it again (or
  `ui_pr_page` for their own pull request's version) and joins the two in the browser. So what it shows of the
  other change is what that person is given of the page: a link to a hidden page is `[restricted page]`, and a page
  that's gone reads as one they can't see. Asking taints the tab as opening the page does. Nothing is sent
  again until they press Save, and every check of a write is made then as for any other. Neither choice they're
  offered can put in, or take out, a line that shows `[restricted page]`.
  **What's pasted in the editor** may be formatted, and its HTML is anyone's (`packages/ui/src/html/paste.ts`). It's parsed in an inert document that is never
  attached, so nothing in it runs or is fetched, and copied into another by a list of the elements a page can hold; only Markdown text made from the copy reaches the
  editor, where it's text as any other is. A link keeps its address only where that's written whole as http, https or mail, and never one into this app. An image is its
  description. The result must say, word for word, what the clipboard's plain text says, which is what a browser shows of it as copied: HTML that holds words nobody was shown, or leaves
  one out, goes in as its plain text. So does one that would give a step another number or a value another heading, and code is cut from the plain text itself, so nothing unseen is in it. What's made to take the editor seconds isn't read either: how much text, how many tags, how wide a table and how deep are held to a limit first. The page sees a clipboard only as someone pastes.
  Each view asks only for what it shows (`ui_page` for a page with the ids of the visible
  pages it links to, `ui_graph` for one team or all), so a tab is tainted only by what it
  opened. Quick open (Cmd-K, Ctrl-K elsewhere) lists every visible page, by `list` once
  per page type, the first time it opens in a tab and again in the background on later
  opens, never at startup; the search page asks `ui_search` as the person types. Each
  taints the tab with every page it returns. Matched words are marked from ranges the
  server sends, sliced into text nodes; no page text becomes HTML. Page markdown renders through commonmark.js in safe mode after its tree is
  rewritten: images become links (nothing is fetched), relative links route in the app only
  to visible pages, and only http, https and mailto stay links. Tables are rebuilt from
  fixed tags; their cells pass through the same rewriting and safe mode. A bare `<br>` within a line
  is drawn as a fixed `<br />`, never the page's own tag; one with an attribute shows nothing. Docusaurus's
  admonitions (`:::tip` … `:::`) become boxes of fixed tags, keyed by its nine types and drawn
  with CSS icons (no SVG in the page). A box is built by moving blocks commonmark.js already
  parsed, never by parsing text again, so its links, images and `[restricted page]`
  placeholders are the page's own nodes, under the same rewriting and safe mode; a fence that
  can't be proved against the page's source leaves the box, or the page, as text.
  GitHub's other constructs are fixed tags of core's own, made from the parsed tree
  (`src/core/gfm-blocks.ts`, `gfm-inlines.ts`), before that rewriting and safe mode. A task's
  checkbox is a disabled `<input>` with no value and no name. `~~` is a `<del>`. A bare URL is an
  ordinary link whose text is its address, http, https or `mailto:` only, never inside code or
  another link, and never one whose text would hold any of `[restricted page]`. An alert
  (`> [!NOTE]`) is the admonitions' box. `<details>` and `<summary>` are the only raw HTML that
  shows as HTML: a block of it is read whole, as those two tags with no attribute but `open`,
  bare marks (`<b>`, `<code>` and the like, dropped) and text, and is replaced by nodes with
  constant tags and that text, escaped. So nothing a page wrote in a tag is copied. The tags pair
  within their container, as a browser pairs them, and a section is made only where both its tags'
  blocks are read whole, at most 16 deep. Any other shows as raw HTML always has, and a tag that
  could close the sections around it from a paragraph or a list leaves those as they were too. The
  blocks between the tags aren't moved or parsed again.
  Headings get Docusaurus's ids, so a link to `page.md#section` lands on the section. That puts
  page text in an `id`, a name the whole document shares, so an id is only github-slugger's
  output alphabet (letters, marks, numbers, connector punctuation, other symbols and `-`), at
  most 512 code units, checked when the id is given and again when it's written, then escaped
  and prefixed `dw-h-`. It can't hold a quote, `=`, `&`, `<` or whitespace, nor name a script's
  global or the app's own elements. The app scrolls to a heading itself, comparing ids, and
  never builds a selector from page text. A fragment it follows or writes is read into the same
  alphabet or dropped, and every hash it writes is `#` or one function's encoding of an id that
  passed, so none can start `#t=`: a page's link can't hand the tab a token (one did, and
  reloading with it logged the reader out). A heading's hash link is an ordinary link with
  fixed attributes, in the web app's page view only. There too, a code block in JavaScript,
  TypeScript, JSON, CSS or HTML is highlighted after it renders: its text is read, parsed by
  Lezer's grammar, and put back as the same text in text nodes, in spans whose classes are
  only Lezer's fixed `tok-*` names; the fence's language only picks a grammar from a fixed map.
  A page's blocks parse and highlight within 50 ms in all, the clock read as they parse and as
  their spans are built, so text a grammar reads slowly stays plain rather than holding the
  reader's tab, and a block a grammar throws on stays plain.
  - **A `mermaid` block is drawn apart from the page, and shown only as an image.** Mermaid is
    large and reads untrusted text, so its output is confined rather than cleaned, with no change to
    the policy above. It runs in a worker of the app's own origin, which has no document and no
    storage, so no token, and is ended after 5 s on one diagram. The SVG it gives back becomes the
    `src` of an `<img>`, as a `data:` URL: there a browser runs no script, follows no link and
    fetches nothing. The page only ever parses it as inert XML, to read it.
    - *A hidden page's path.* Mermaid decodes text after redaction has read the block: `#47;` is a
      `/`, and `**` in a `` `label` `` goes. So a diagram is shown only where each of its labels
      stands in the block character for character, which redaction read. A label that could name a page
      (it has `.md` in it, or a `.` or `:` before a slash) has to stand there unbroken, between marks
      that end a path and a URL for redaction: drawn, `on\ncall.md` reads as `on call.md`, which
      redaction didn't (it reads a `<br>` so, but not Mermaid's other breaks), and it read `docs/plan-b` as no `docs/plan`. It may be drawn over two lines
      only where Mermaid breaks a long one, at a space or right after a hyphen. Any other label may
      have a `<br>`, a `\n`, spaces or a comment between its lines. Tests hold the check to redaction
      itself: wherever it takes a hidden page's name, broken anywhere and beside any mark, redaction
      reads it there.
    - *Mermaid's own words.* Allowed, though not in the block: a number or a date (a pie's `25%`), a
      git graph's `main` and the ids it gives commits, the brackets round a sequence's `alt`, and how a
      class diagram writes `<<interface>>` and `run() void` (`«interface»`, `run() : void`). A diagram with any other (C4's `[Person]`, a requirement's `Risk:`) stays code.
    - *What no label says.* So does one with HTML in it, a picture, a style that names one, or one
      that draws letters in another order (`letter-spacing`), or dashes too fine to paint quickly.
    - *What it doesn't stop.* An author who means to tell a hidden page's name can cut it into two
      labels and place them side by side (a quadrant chart takes coordinates), as they can cut it in
      two in a sentence. Redaction reads names, not intent.
    - *Anything else stays the code block*, as written: one past 20,000 characters or the page's
      first 20, one Mermaid can't read or draws late, or an image the browser can't show. One that's
      late or past 2 MB ends the worker, so the page's later ones stay code too. Under a
      diagram, its source is one click away.
  - **Exposed to extensions that reach 127.0.0.1 pages.** While the web app is open, an
    extension that can script `127.0.0.1` pages can read its token from that tab's session
    storage, and one with `webRequest` and `extraHeaders` access to `127.0.0.1` can see its
    `Authorization` header (tested in a real Chrome).
- **The wiki views** (the sidebar, the index, a page's rail, a folder's page, and the overview's lists):
  - **What they taint.** Each taints the tab with the pages it returns, and with the teams
    whose pages a title it shows names (a title can link to a page of a team the reader is on),
    counted on what it returns, never on what it chose from.
  - **Editing stays possible from the tab you read in.** The tree's folders the app opens by
    itself, a page's links, backlinks and related pages, and every list on the overview (recently changed,
    due soon, past their review date or unowned, changed since they were verified, the drafts your teams own,
    what waits for your review, your open changes, open comments, open tasks and links that lead nowhere) list at first only
    pages of internal or the current page's audience whose titles name no other team's page, and
    the tree only the folders holding one: they taint nothing new, so opening the overview never stops a
    save. They count the rest, so an owner knows that a page of their own team's is past its date, and
    the counts above the lists are of every page they can see. "Show N
    more" asks for them, and they taint, a folder holding only a team's pages with that team.
    `test/overview-taint.test.ts` holds the overview to it, over generated pages for five readers.
  - **History has no commit subjects.** A subject can name a hidden page, so a page's history
    is a date, an author, a sha, and whether an agent wrote it (below). The list stops where an older version at that path is
    another page, one the reader can't see, or the page for another audience than today's, whose
    commits would draw what that audience saw.
  - **Labels, and the search and index filters.** `ui_filters` gives the visible pages' labels
    (`applies_to`), each with how many of those pages carry it, and their folders. Asked by a screen
    itself, it reads internal pages alone, so opening the overview, the index or the search screen
    taints nothing with it; it counts the labels and folders only a team's pages have, and "Show N more"
    asks for them, which taints with every page read. A label that could name a page (one with a
    character a link, an escape or a tag needs, with `.md`, a Notion id, `http:` or `//` in it, or with
    both a dot and a slash) is left out by its shape alone, whether or not a page is there, so what's
    missing says nothing. The index filters by label, and people's search by label, folder and when git
    says a page last changed. A label or folder only hidden pages have gets exactly the answer of one that never
    was: an empty list. Where git can't date the pages, `changed_within` is refused with the
    reason and isn't offered.
  - **Open tasks across pages.** `ui_tasks` gives the unticked boxes on the visible pages, read from each
    page as its reader is shown it, so a task or heading that names a hidden page reads `[restricted page]`,
    as it does there. A task is page text, so it taints as opening its page would: with the page, and with
    each team whose page its text, title or description names. The overview asks for pages that would taint
    nothing, counts the others, and gives those on a click. A call reads about 2 MB of text it hasn't
    before, whoever asks, and says how many visible pages are left.
  - **Links that lead to no page you can see.** A reader is shown `[restricted page]` for a link to a page they can't
    see, and the same for one to a page that isn't there. Whoever is writing a link, and the page's owners, are told
    of both in the same words.
    - **For the owners,** `ui_dead_links` reads only the text the caller is shown of their teams' pages: where it
      reads `[restricted page]`, with the words around it. So it says nothing the page doesn't, and can't tell which
      of the two it is. It taints, and lists unasked, as `ui_tasks` does.
    - **Their pages whose files changed,** `ui_source_changes`: how many of each page's `sources` did and since when, read as `ui_sources` reads them, with the caller's own token, or in team mode only what the caller can read. Since when takes GitHub's record of the branch, and one GraphQL query that only reads: what a file's id was at each of its commits. It names no file, and a path that's hidden
      from the caller on any page naming it is read for none. It taints with the pages it lists, and unasked lists only those that add nothing.
    - **While it's written,** the app sends `ui_link_check` the paths the links lead to. It looks only among the pages the
      caller can see, so a hidden page, one that isn't there and one that didn't load are one case in the code, whatever is
      typed. What's typed is never redacted to find out: redaction also reads a path typed as words, and another
      site's URL that ends as a hidden page's path does, and those it hides only where the page is there. Pages of
      another audience than everyone's or the edited page's are counted, never named, and taint nothing. Capture asks as
      for everyone's page, since its audience can still change. The paths go in no audit event.
    - **A link to a heading** is checked in the browser alone, against the headings in the text and the anchors in its HTML. That HTML is
      read by `DOMParser`, whose document runs nothing and fetches nothing, and is never attached (`packages/web/test/layout.e2e.test.ts` watches Chrome's requests).
    - `test/dead-links.property.test.ts` holds both to it: the same pages in two repositories, one with the pages linked
      to there and hidden, one without them, for each reader who can't see them, with and without `site_url`.
    - **On screen before this, and still:** a path typed as words or in code, or another site's URL ending in one, reads
      `[restricted page]` only where the page is there. So does, the other way round, the second definition of one
      label on a page: a placeholder where its page isn't there, nothing where it's hidden.
  - **Your open changes.** `ui_my_changes` lists the open pull requests the caller made through Docsworth:
    `ui_page_prs`' test of which are Docsworth's, theirs by GitHub's word for who opened each, or in team
    mode by the ledger. Each is said by its page's title, its kind, number, link and date: never its own
    title, branch or files. Which page it's about comes from its files, looked up once GitHub has given its
    last answer. One about no page the caller can see is neither listed nor counted. A page only the pull
    request has shows by its title there and no id, since a head can claim any id, and only where nothing
    says it's a page the caller can't be told of: one at a hidden page's path, with its id, or from a pull
    request that takes away or changes any page they can't see now, or its attachment, is none. That does tell someone who
    opened such a pull request that a path or id they guessed is taken; they can read the repository they
    pushed to. In a folder, which doesn't record whose a change is, it lists the drafts the caller's own
    teams don't verify, as the overview already lists the ones they do.
  - **Waiting for your review.** The same tool, asked with `reviews`, also gives others' open Docsworth pull
    requests about a page a team of the caller's owns, from the one listing GitHub gave. Every rule above
    holds, by the same code: which page it's about, what a new page may say, what's shown unasked, and that who may see
    what is read after GitHub's last answer. A new page counts by the owner its head gives it. Each row adds who opened it: on a team
    server, whom the ledger says its account opened it for. The caller's own are left out, a pull request their own account opened
    beside a team server included. Someone on no team is told of none, and no one else's files are read for them. What of
    another's can't be read takes nothing from the caller's own list. Of a page only a pull request has, its fields are kept
    in memory by path and blob, never its text. It writes nothing: approving is GitHub's.
  - **Going through a list,** a page at a time, starts from the rows on screen, and each page it opens is the
    `ui_page` a click on its row would make, tainting as that does. The app names no page ahead: it has ids alone. The tab
    keeps those ids, and which are done, in its own session storage, never a title, a team or a filter; a new token
    or a Disconnect removes them. A page that's gone or hidden since reads as an unknown one. What the last Verify
    said, with its page's title, is held in memory until the next screen.
  - **Whether the caller could verify a page** (`ui_page`'s `can_verify`) says nothing of anyone else: they're on its
    team, may write, the policy allows it, and it isn't retired. It decides where the app puts Verify. `verify`
    asks each again, live, and takes only the version on screen, as before.
  - **A folder's page.** `ui_folder` gives a folder's index page wherever the caller can see it, and of the
    rest, at first, only what adds nothing to that page's audience, with a count of what's left. A folder
    of hidden pages alone answers exactly as one that was never there. A description is page text: redacted
    as such, tainting with the teams it names, and left out for someone the policy refuses `read`. Pages are
    sorted by the title shown, so their order tells nothing of a hidden page's name.
  - **Fields, and a folder as a table** (`collections`; `src/core/page-fields.ts`). A page's value for a field is its text, and everything done
    with one is done with what its reader is shown.
    - **Sorting, filtering, grouping and counting go by the value as shown.** By the one written, a filter would tell a reader whether a guess at a hidden page's
      name is right. What someone asks for is compared as they typed it, and never redacted. `test/collections-guess.property.test.ts` works out each answer
      from what `read` shows, for five readers.
    - **A value is redacted as it's written,** and only then made a line. Cut, escaped or closed up first, it can name a hidden page to a person and to nothing that hides it. So one that's too long is never cut: it's `…`.
    - **A collection nobody told them of.** Someone who can see no page in a collection's folder gets, from every tool, the answer they'd get if it weren't
      declared: the folder, its fields' names and their options are in no answer or refusal. They're told of one only through `collectionsFor`, or by a page they can see in it.
      `test/collections-hidden.property.test.ts` asks every tool, in two repositories that differ in that alone, and compares what GitHub is asked for too. Whoever the policy refuses `read` is told of none.
    - **Telling of one taints** where only teams' pages say it's there, whatever comes back: a refusal that lists its fields, or a filter that finds nothing. The folder's page
      gives such a folder as any other until those pages are asked for, and `ui_capabilities` leaves it out unless it's asked with that team's `with_acl`.
    - **An option can't be shaped like a link, an address or a file.** The config refuses it by its shape, and by its shape without the characters redaction reads past. Left out while a hidden page has that path, it would say that the page is there.
      An old wiki address's letters run together have no shape to refuse. As an option they're the config's own words, shown alike on a page and in the list of options, whether or not there's such a page.
    - **The citation gate holds.** `read` gives values only where it gives the text. `list` names a page that matches and can't be cited, as `search` does in `excluded`, with none of its values.
    - **Counts.** `others` counts the pages left out whatever is asked for, so a filter says nothing of a team's value to a tab that hasn't read it. Asked for with `all`, the
      tab is tainted with every page the order and the counts came from, not only those returned.
    - **What the address holds** is names and options the config declares, in the letters of a heading's id (`hashFor`). A filter by any other value is sent beside it, and kept by the view alone.
      The audit log has the names of declared fields, and never a value.
    - **Setting one** is a write as any other: judged by the default branch's page, held to the taint check, and refused where the caller is shown its value redacted.
  - **The byline claims no more than that list.** `ui_byline` names nobody from before the point where
    it stops, and gives a date of creation only where it reaches the commit that made the page. No
    author's email leaves the server. In team mode a commit by the server's account is credited to
    the people its `Co-authored-by` lines name in the form the server writes, never to the account,
    here and in the list; no other text of a commit's message is read.
  - **Whether an agent wrote a change is a yes or nothing,** in the byline and on each commit listed. git is asked
    which of the commits already listed have, on a line of their message, `Docsworth-Agent: yes` or a known agent as
    co-author (`src/core/agents.ts`), and answers with their ids: the messages stay in git. A version a reader isn't
    shown isn't among them, on a merged branch either. It's what the commit says: anyone who can commit can write that
    line, or leave it out, and a session over HTTP is what its client calls itself. So nothing is decided by it: no
    gate, search order, permission or answer to an agent. Where the last change left the page's text as it was, the byline
    also says when an agent wrote that, from the versions in the list alone: where the list stops first, it says nothing.
  - **How much a change adds** is counted in the text its reader is shown, on the change's two sides. A pull request's
    count is of the page's file as it is, as its diff is. Whether an agent is asked to cut goes by the text as its
    person is shown it: by the whole file, the answer would say how many words the page hides from them.
  - **A change's two sides** are the page as the reader may see it then and now. Each is
    redacted against today's pages and against the pages as they were at its commit: a path that
    held a page the reader couldn't see then, or can't see now under that path or id, or one that
    doesn't load now, reads `[restricted page]`, and a version they can see both then and now
    takes its path's place, so its URL then resolves its relative links. Where its commit's
    config read links otherwise (another docs site or repository), it's redacted against that
    config too. A side is withheld, one value whatever the reason, when it isn't this page, the
    reader couldn't see it, a page that changed since can't be read as it was then (too large, or
    missing), more than 500 pages changed since, or its commit's config can't be read or named
    another knowledge root. A shown side
    taints with its own audience and with what it links to, names or supersedes.
  - **An old version, and any two compared,** are such sides: of commits in that list only, any other
    refused as an unknown one. A link in an old version leads to the page that was at that path then,
    wherever it is now, never to another that took the path. Its images and attachments aren't
    shown, as the file there now may be another, with other readers.
  - **Restoring an old version** (`ui_restore`) is a write, and `propose_edit`'s: that tool's policy,
    checks, taint and lander, so a pull request, or a draft in local mode. It puts back the text,
    title and description, and never verifies. Everything else stays today's, the owner, audience and
    status included. The page must be the version the reader had on screen, checked against the file
    being replaced, or a change nobody saw would be undone. A version its reader isn't shown whole is
    refused, whether the page they can't see is hidden or was never there. The pull request names the
    commit and its date, never its author or subject.
  - **What a page links to** (`ui_links_out`) is read from its text as its reader is shown it, so a
    link they can't see names and counts nothing. Each page comes with its description, redacted as on
    its own page: the web app shows it when a reader rests on a link. By itself the answer holds only what
    adds nothing to the page's own taint, so a description that names another audience's page is left
    out, and a link to such a page shows no preview and doesn't say why. An attachment `ui_attachment` wouldn't serve is left
    out without a word, one beside a hidden page like one that isn't there. Another site is its host
    alone, as text.
  - **Related pages** (`ui_related`) are found among visible pages only: a hidden page neither appears
    nor makes two others look related. It taints with a page that only made a link in common, too.
  - **Gone files come from the page as its reader is shown it,** by `freshness`'s rule (each
    reference dated by its line). A file named only inside a link to a hidden page names nothing.
    A line is dated only where redaction left it as it is, matched to the one line of the file
    with that text; a reference on a line redaction changed is checked at the page's newest
    change alone, and the rail says so. A file named in a link to a team's page the reader sees
    taints the tab with that team, as the page view does.
  - **Sources** are read with the caller's own token, as verify reads them. A source's
    repository and path are shown only once it's confirmed, by the rule verify goes by; with no
    `github.repo` there's nothing to confirm against, and nothing is read. Reads are kept per GitHub user, never shared between users.
  - **A changed source's lines** (`ui_source_change`) are read by the same rules, and shown as text, never as
    Markdown or HTML. Neither text is kept, or recorded in the audit log. It's asked for by its place in the page's list, not by
    name: asked by name, the answer, or the time it took, could say that a source the list doesn't name is there. The
    lines are another repository's, so the page's `acl` says nothing of them: they're shown to someone whose own token, or on a
    team server GitHub's word on them, reads that repository. A file of the knowledge repository's own can name its pages (CODEOWNERS
    does, and a site's menu), so its lines are redacted for the reader and noted as the page's text is, a line beside one that
    names a hidden page with it, now and then. One that was among the pages at the commit named, by the config there, isn't shown.
    Still not redacted: a page's title written without its path, and the path a page had before it moved, which only an old version of
    the file gives. Whoever is shown these lines can read the file itself on GitHub. `docsworth stale --diff` redacts nothing: it's run by someone with the checkout.
  - **Git** is read with the index unlocked, pathspecs literal (but the pathspecs gone files
    build, each with its own magic), and signatures and lazy fetching off; rename following is
    off but where gone files follow the page's own moves. A partial clone
    isn't read by a git that ignores GIT_NO_LAZY_FETCH (all but 2.44.1, 2.45.1 and 2.46 or later),
    nor a shallow clone, as `freshness` refuses them.
- **The trust boundary is the user's account.** A process running as the same user can
  read the token file, as it can read the user's GitHub token. `serve` adds no access a
  local program of the user's didn't already have.
  - **Also out of reach, before pairing as after it:**
    - an extension with the `proxy` permission, which can route the browser's `127.0.0.1`
      traffic through a proxy it picks and read the token in transit (tested in a real
      Chrome);
    - a program that can capture loopback traffic: root, on a stock Mac;
    - a program with the Accessibility or event-posting permission, which can also answer
      the dialog.

## The login service (`docsworth service`)

The login service is `docsworth serve` for every knowledge repo the user registers, in one
process on one port, started at login by the platform's service manager. It is still one
person's server, on their machine, with their identity per repo, on `127.0.0.1` only; every
rule of the local server above holds, per repo.

- **Each repo apart.** A repo is served at `/r/<name>/mcp` (a name of lowercase letters, digits
  and hyphens, which needs no encoding). Each has its own config, its own identity (its own
  GitHub token and teams), its own audit log, and its own sessions: a session id is found only
  under the repo it was opened on, and taint is a session's, so a repo's. Every read goes
  through that repo's `visiblePages(identity)`. `/mcp` answers only on a server of one repo; on
  the service it says to choose. An unknown name gets `unknown_repo`, after the token.
- **One token for the server.** The service already holds every repo's identity for the same
  person, so a token per repo would protect nothing more, and would mean a dialog per repo. The
  token is kept as `serve`'s is, in `$XDG_STATE_HOME/docsworth/service/serve-token`; `docsworth
  service install --rotate-token` replaces it. `GET /repos` (each repo's name and state, and
  who it reads as or why it can't start) and `POST /connect/issue` (a single-use code for
  `docsworth open`, as serve's opener issues) need it, with the Host and Origin checks of the
  MCP routes.
- **Nothing secret in the unit.** The launchd agent or systemd user unit runs an absolute node
  and the CLI's own path, recorded at install, with `PATH` (node's and `gh`'s directories, then
  the system's), `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `DOCSWORTH_GITHUB_API_URL` when set.
  Never `GITHUB_TOKEN`, `GH_TOKEN` or `DOCSWORTH_GITHUB_USER`. And since launchd's and systemd's
  own environments can still hand those to the process, the service drops all three before it
  builds any identity: a token would act for every repo, and the pin variable would override
  each repo's own pin. Identity comes from `gh`, per repo. systemd values have `%` and `$`
  escaped, so a path can't expand into another; a value with a line break or NUL is refused.
- **The CLI proves the server first.** `docsworth open`, `install`, `restart` and `status` send the token
  only after the server on the port has answered `/pair/prove` for it (the extension's proof),
  so a program that took the port while the service was stopped gets nothing.
- **The port stays taken, on macOS.** The unit has launchd open the port, on 127.0.0.1 only, and hand
  the listening socket to each process it starts. launchd keeps it as long as the service is loaded,
  so a crash, a kill, a restart or an update leaves no moment when another program can take the port
  and be sent an open page's token.
  - **What the server checks.** It takes the socket only if it's at 127.0.0.1 and its own port, before
    listening on it. When another program has the port as the service loads, launchd says nothing and
    hands over a socket with no address, and listening on that would open a random port on every
    interface. Then, and when `service.yaml` names another port than the unit, the server listens for
    itself, on 127.0.0.1, as it did before.
  - **What's left.** The port is free to take while the service isn't loaded: before login, after
    logout, switched off in System Settings, or while `service install` loads it again. It isn't held
    when another program had it as the service loaded, for a unit written before 0.9, or when
    `service.yaml` names another port than the unit. `docsworth service status` says so once the
    service answers, and names the command that fixes it. A restart (`service restart`, `add` or
    `remove`) of a loaded service is in place, even when it doesn't answer; the unit is loaded again
    only when the server answers that macOS isn't holding the port, so there was nothing to let go of.
    The server tells this only to who holds its token, in team mode the admin.
  - **On Linux** the unit is as it was: nothing holds the port between two processes.
- **`docsworth open`.** It opens `http://127.0.0.1:<port>/r/<name>/#c=<code>` through
  osascript's stdin on macOS, as serve's opener does, and the tab trades the code at
  `/connect`. Elsewhere it prints the link: `xdg-open` would put the code on a command line.
- **A repo that can't start.** Until its identity is proven and `server_start` recorded, a
  repo answers 503 with the reason, and is tried again after 15 s, doubling to 10 minutes, or
  at once on a request when its last try is 15 s old. One repo's failure never stops another.
  A started repo keeps the token it proved. If GitHub later refuses that token outright (401),
  its identity is built again from `gh`, at most once a minute, and kept only once it answers;
  a 403 or 404 never does that, so whichever account `gh` has active can't stand in for the
  one the repo proved.
- **Audit, per repo.** Each repo records `server_start` once it starts and `server_stop` at
  stop. A pairing step goes to every started repo's log, since the token reaches each; a
  required log that refuses `requested` or `claimed` stops the pairing. While no repo has
  started, pairing records nothing, and no repo can be read until one starts.
- **What remains.** The web app's Connect has the extension's limits: a click on Allow pairs
  whatever asked, whatever it claimed to be (Pairing, above). The browser keeps the token
  past the tab, with what that exposes (How a tab gets the token, above).

## The Mac app (`packages/desktop`)

The app is a window on servers this document describes already: the login service on this Mac, and
teams' servers. It adds no server, no route and no right: it shows the web app in macOS's own WebKit,
and runs the CLI it carries. What it holds itself to:

- **One server per window, its data apart.** Each server the app opens has a WebKit data store of its
  own (this Mac's at each port, and each team's), so no page can read another's token. A page may load
  its own server only. A link elsewhere opens in the person's browser, and nothing but a link does; a
  `file:`, `data:` or unknown address never does. WebKit doesn't say who pressed a link, so a server's
  page can press one itself, as it could in a browser.
- **This Mac's server proves itself before every full page load.** The app has its CLI run the proof
  that `docsworth open` runs (`/pair/prove`), holds the load until the answer, and lets it go on only to
  the address that proved itself. A program that took the port gets that request and nothing else.
- **An open page is cut off when the service ends.** A page sends its token with every call. macOS
  holds the port while the service is loaded (above), so usually there is nothing to take. For the cases
  where it isn't held, the app watches the service's process. When it ends, or before the app itself
  changes the service, the app stops everything the page asks for, and cancels what it had asked for
  already, until the server has proved itself again.
  - **What's left.** The app hears of the end a moment after it. Tried with a page calling without a pause and a
    program taking the port at once: its calls got through for 13 to 54 ms, each with the token (the app
    was 141 ms late at worst on a CI runner short of CPU), and an ordinary page would seldom send one. macOS slows an app whose windows are hidden, and on a busy Mac it then
    acted up to half a second late, so it asks to be slowed less while it has a page of this Mac's. On a Mac too busy to run WebKit's processes, calls the page was
    already waiting for can follow, nearly all of them at worst. Between a proof and the page's first bytes, about a tenth
    of a second, a program that took the port would get that one request, which carries no token. A
    browser's tab in the same cases is as exposed as it was.
- **It signs in the way `docsworth open` does,** with a single-use code, put in the page's address by
  the app itself. It asks for one only for a page with no token or a refused one, once a load, and
  never after **Disconnect**, until the person connects it themself. Another program can't read the code
  from a process list: it reaches the app through a pipe.
- **The page can't call the app.** There's no message handler and no script the page can see. The app
  asks the page three things, from a script world of its own: whether it has unsaved edits, whether
  it's connected, and its title for the window. The title is in no file the app writes.
- **Removing a team revokes first.** It goes through the web app's Disconnect. The app deletes what it
  kept only once the server has revoked its token, or the person says to remove it anyway, having
  been told that the sign-in then works until an admin ends it.
- **A certificate macOS doesn't trust is refused,** with no way past it.
- **The service it installs is the CLI's,** with the app's own Node, whose one entitlement lets it
  compile JavaScript. It installs one only from `/Applications` or `~/Applications`, on the person's
  yes, and removes only one it installed or one whose files are gone. Its token file and unit are as above.
  - **In place of an older docsworth's, on a click.** The registry, the port and the token stay as they are. Where the app's
    would drop a setting of the old unit's, or a repo is in a folder macOS keeps background services out of, it isn't
    offered. If a repo that was served isn't afterwards, or its audit collector gets nothing for want of pro, the old unit is
    put back as it was. Nothing in a repo is read before the click. For one on another drive macOS then asks
    the person whether the new service may read it, and the bar says so first. A team server is never replaced: its admin updates it.
- **A download updates itself, and takes only what our key signed.** It looks once a day, if the person says
  it may, and installs only on their click. An app built from source has no address to look at, and never does.
  - **Three signatures.** The feed that says what's new is signed with our update key, names the app it's for,
    and isn't believed otherwise. The disk image it points to is signed with the same key, checked before it's
    opened. The app inside is signed with our Apple certificate, and Apple has checked it. An older version is
    refused, even one that says it's newer.
  - **What it tells GitHub,** where the feed is: an IP address and the app's version, as any download does.
    Nothing of the person, their servers or their pages, and no system profile.
  - **If we lost the update key,** a disk image signed by our certificate and checked by Apple can bring in a
    new one, after installed apps have failed to believe the feed for 20 days. So whoever holds either the
    update key or the certificate could, in the end, ship code to every download. Both are in the keychain of
    the Mac that makes a release, which also builds the app and so runs this repository's code and its
    packages. What we can check from outside is checked first: the CLI is the tarball npm serves, and Node is
    nodejs.org's.
  - **The Node inside is ours to keep current.** A weekly run (`node-pin.yml`) fails when it misses a security
    fix.
- **What remains.** The token is in the app's WebKit storage, in the person's own `~/Library`, where
  another program running as them can read it, as it can read a browser's or the token file.

## Team mode (`team:` in the service's registry)

Team mode makes the login service one server that several people reach from their own machines,
each as themselves. It is opt-in: without a `team:` section the service is the local server
above, unchanged. The server runs as a machine account of its own, and every rule below is in
addition to the login service's.

- **Reached through a TLS front.** Docsworth still listens on `127.0.0.1` only. A front
  (`tailscale serve`, Caddy, nginx) terminates TLS at the team's origin and forwards to it, so
  certificates are the front's and Node's server is never on the network. Docsworth reads no
  `X-Forwarded-*` or `Forwarded` header. On every request, Host must be the team origin's host
  or loopback, and a browser's Origin the team origin (or an allowed extension). The loopback
  Origin is refused everywhere but `/pair/prove`, which takes no token and only shows that the
  server holds one, for the CLI.
- **An invite per person, a token per client.** The admin vouches for each person:
  `docsworth service invite <login>` makes a link, and GitHub must give that login read access
  to a repo the server serves. The link's code (22 characters, 128 bits) is in its `#i=`
  fragment, so no server or proxy sees it in a request line. It works once, for one person, until
  it expires (24 hours by default, at most 7 days), and a second claim is told the link was used.
  Failed claims past 30 a minute answer 429, but a valid code is looked up first, so it still
  claims. A claim gives that client a personal token: `dwp_`, a 12-character id, and a 256-bit
  secret.
- **What the server keeps.** `people.json`, in the service's 0700 state directory, 0600, read
  without following links and written whole or not at all, holds each token's id, the SHA-256
  of its secret, the person's GitHub user id and login, the client's kind and label, who invited
  them, and the day it was last used. Never a secret: a 256-bit random secret can't be guessed,
  so a slow hash would protect nothing more. A presented token is found by its id and its hash
  compared in constant time. A token unused for `token_idle_days` (90 by default) stops working
  and is removed.
- **Revoking.** `docsworth service revoke <login>` removes every token bound to the person's user
  id and every invite outstanding for them, the admin's unclaimed one included; `revoke <id>`
  removes one token, every token it connected (a person's other clients connect through their
  own token, and each remembers which), and their outstanding invites. Their sessions close, and
  their next request is refused. A request admitted while their access held can still finish
  after it's revoked, here or on GitHub: what it returns is limited to that one request, and to
  what they could already see when it started. Local mode behaves the same.
- **The clients.** The web app, served at the team origin, takes an invite's code out of the
  address bar and the tab's history entry before anything else, and claims it only when the person
  clicks **Connect**, so a link scanner that runs the page's script doesn't use it up. It keeps
  the token as connect-once keeps a local one, in the team origin's local storage. **Disconnect
  this browser** revokes the token on the server before forgetting it, with any other this
  browser holds, and forgets the pages it remembers, whoever's they are. One the server couldn't be told about isn't used again, but stays on a list
  in local storage of tokens to revoke, as one that another invite replaced does; every connect screen
  then says a token may still work, and offers **Try again**, or the admin can revoke it. Settings' link for another browser or the extension is a
  self-invite: once, for ten minutes. The extension joins with a pasted invite (below).
- **On a phone's home screen.** The web app can be added there: it has a manifest (`/app.json`) and icons, and
  no service worker. It keeps no page for later: what it shows, the server has just given it.
  - **On an iPhone or iPad it's a client of its own.** Its storage is apart from the browser's, so it has its
    own token, which `docsworth service people` lists as `Home screen on iOS`. An invite opened in the browser
    can be copied there, unclaimed, and pasted into the app. On Android the app and Chrome share one token,
    listed as `Chrome on Android`.
  - **Chrome on Android sends Google words you hold a finger on.** That's Chrome's Touch to Search, for any site:
    it looks the word up as you hold it, before you press anything. Chrome may send the text round the word too,
    only where Touch to Search is fully on, and the page's address, only where "Make searches and browsing better"
    is on as well and Google is the default search. Docsworth doesn't stop it: it would have to make its pages'
    words unselectable. Each person can turn it off in Chrome's settings, and a company can for its phones, with
    Chrome's `ContextualSearchEnabled` policy. Think of it before a team reads restricted pages on Android.
  - **Installing it on Android tells Google of the server.** Chrome has Google build the app, from the server's
    address, its name and its icons. No page's text and no token are in that.
  - **A lost phone.** The token is behind the phone's own lock, as in any browser. `docsworth service revoke
    <id>` ends it at once, with whatever it connected.
  - **An invite on the clipboard** can be read by an app the person pastes into, and on Apple's devices can
    reach their others. Whoever uses it first is connected as the person it's for. It's copied only on a tap,
    and works once, until it expires. An "already used" the person can't explain means telling the admin,
    who looks at `docsworth service people` and revokes what nobody knows.
  - **Losing access to a page ends it on the phone too,** but for three things: an unsent draft of it, until
    its tab or app is closed; a page already on screen, until the app next asks the server; and the picture
    the phone's app switcher keeps of the last screen. The first two are so on a computer, but a phone's app
    can sit open for longer.
- **The admin's routes stay on the machine.** `/admin/invite`, `/admin/people`, `/admin/revoke`
  and `/admin/repos` take the server token, and only with a loopback Host: never through the
  front. A personal token is refused there, and the server token is refused on every MCP route.
  The pairing routes and `/connect` answer `team_mode`: there may be no one at the server to
  click Allow.
- **Identity, per person, from GitHub.** A token is bound to the person's numeric user id, so a
  rename keeps their access and whoever takes their old login gets none of it. On each repo,
  with the server's token, Docsworth reads the person's current login by id, their permission
  on the repo (none, or a 404, and every tool for that repo refuses them as `forbidden`; their
  other repos are unaffected), and the member lists of the teams the repo names (its pages'
  audiences and owners, the policy's allowlists and admins). Each list is read once for everyone,
  so the cost doesn't grow with the number of people. Nothing GitHub said is used for longer than
  `identity_cache_seconds` after it said it: an identity expires when the oldest read it was built
  from does, and writes read the permission and every list again. GitHub not answering fails
  closed, whatever `policy.github_unreachable` says.
- **The server's account must be able to answer.** A repo starts in team mode only once the
  server's account proves it can read the org's teams (`read:org`), and it reads every named
  team's members then. A team the account can't list (a secret team it isn't on) lists no one,
  so its pages are hidden from everyone, and `docsworth service status` names it and fails until
  it's fixed. Without push access, the server answers every write `unavailable`.
- **A person's repos.** `/repos` lists only the repos GitHub gives the person, each with their
  access. Only `/r/<name>/mcp` serves MCP, and a repo the person can't access answers as a name
  that doesn't exist. Where GitHub doesn't answer for a person's access, the MCP route answers
  503 without naming the repo; during an outage, that 503 against another name's 404 does say the
  name exists.
- **Sessions are their token's.** A session id is found only with the token that opened it;
  with any other token, even the same person's, it is unknown. Taint stays per session. A person
  holds at most 16 sessions per repo (at the cap, their own idlest is reclaimed, never someone
  else's), and a repo at most 256: past that, the one quiet longest is closed for a new one if it has
  been quiet for over 30 minutes, whoever's it is, and else the new one is refused.
- **Writes as the server's account, crediting the person.** Every check made today on the
  caller is made on the person: push access, the owner team, the policy's allowlists, taint,
  protected fields. The server's account makes the commits and opens the PRs, with its own
  token, and each commit message ends with the person's `Co-authored-by` trailer; a PR's body
  says whom it was opened for (and, where that's known, whether an agent wrote it), and a verification record's `by`, and a comment's, is the person. Since every PR's
  author is the server's account, and a PR's body can be edited by anyone with triage, neither
  says whose a PR is: a ledger the server alone writes (`team-prs.json` in the repo's state
  directory) does, by PR number and branch. A PR is a person's to add to only where the server's
  account opened it and the ledger names them; any other is the one not-found.
- **Teams only comments name.** A comment stays with the audience it was written for, so the server also
  asks GitHub about the teams that only comments name, for that alone: they show nobody a page. Anyone
  with push can name a team there, so at most 50 are asked about, those GitHub has listed since the server started
  first; the log says how many were left, and their teams' comments are hidden from everyone. A person
  waits at most 5 seconds for these teams: where GitHub is slower, or fails, those comments are hidden
  for up to half a minute, and nothing else is refused. One GitHub doesn't list never fails `docsworth service status`.
- **Sources, only where the person can read them.** The server's token can read repositories
  the person can't, so verify, an agent's `read`, `ui_sources` and `ui_source_change` ask GitHub whether the person can read a source's
  repository before anything of it is read, the per-run memo and the cache included: a public
  repository, or a permission above none. Otherwise the source isn't checked, and the answer says
  so, with one reason for "can't read" and "couldn't ask", so neither is told apart.
- **Audit, per person.** Each event's actor is the person, with their token's id and `via:
  "team"`. A token's life (`invited`, `self_invited`, `claimed`, `claimed_again`, `revoked`,
  `expired`) goes to every started repo's log; when a required log refuses `invited`, `self_invited`
  or `claimed`, nothing is issued.
- **What it costs.**
  - Identity is the admin's word, not a GitHub sign-in: whoever opens the link first is that
    login to Docsworth. The org's SSO and MFA gate who is in the org and the server's account,
    not each request. A link read in transit (the chat or email it was sent by) before the person
    opens it can be claimed by the reader; its short life narrows that, and the person then sees
    "already used". The browser's history keeps the visited URL, fragment and all, until the code
    is used.
  - Docsworth computes the ACL from the server's account's view of GitHub. Since GitHub must give
    each person read access to the repo, a mistake there shows only pages the person could clone
    anyway, and "`acl` isn't confidentiality" still holds.
  - A person can approve the PR the server's account opened for them, which GitHub wouldn't let
    them do on their own PR; with one approval required, code-owner review then no longer means a
    second person. The server's account must not be able to bypass branch protection (an admin, or
    a custom role that may, without "enforce for admins", or on a bypass list), or its stolen
    token could merge: `access-review --server-account` reports whether it can, and says
    unverified, never no, where GitHub doesn't show what a custom role may do.
  - What a leaked credential reaches: a personal token, that person's reads and PRs, and new
    tokens for them, until they're revoked or the token is idle; `people.json`, nothing; the
    server's token or its host, everything the server's account can do.

### Guests

A guest is someone with no GitHub account whom the server's admin lets in by name (`docsworth service invite --guest "<name>"`): to read
`internal` pages, and comment on them. (`src/core/guest.ts`, `GuestIdentity` in `src/core/team/identity.ts`.)

- **It takes two to let one in, and both are asked on every call.** The repository says that it takes guests, `policy.guests: internal` in its config
  on the default branch, as the server's checkout has it. The admin names the guest, the repositories, and until when: 90 days, or up to 365.
  Repositories are kept as GitHub names them, so another one registered later under the same name lets nobody in. Without `policy.guests`, nobody is a guest, whatever
  the admin does. Outside a team server the key does nothing.
- **GitHub isn't asked about them,** having nothing to say. (Before a comment of theirs is written, the server's own account is looked up, so that a token GitHub has stopped accepting is replaced; where it can't be, they're told only
  that nothing was saved.) So nothing outside ends their access: only their end, `docsworth service revoke --guest`, a renewal that
  leaves the repository out, or the repository no longer taking guests. Each holds from the next request, in a session that's open too. Past
  their end nothing of theirs comes back: renewed, they need a new link.
- **They have no clone, so no rule leans on one.** "They could read the repository anyway" is why some small things are let slip for everyone else. Not for a guest:
  - **The tools they have are a closed list** (`guest` in `src/core/tool-registry.ts`): the web app's reading views, and `ui_comment`. A new tool is closed to them until
    someone marks it. None reads a file that isn't a page, a pull request, or GitHub, and no agent's tool is theirs. `toolRefusal` asks it first of all.
  - **Search order** comes of the pages they can see alone, in an index of their own. Everyone else's weighs words by how many pages hold them, hidden ones too.
  - **A page's `version`** is a hash of what they're shown. Everyone else's is the file's blob, whose name would confirm a guess at a hidden link, offline, once the rest of the page is known.
  - **A page whose owner doesn't resolve** is said to be so, and not whom `CODEOWNERS` has for it. Nor are `CODEOWNERS`' teams offered, a policy rule's teams named, or files that aren't
    valid pages counted.
  - **A path they write out in a comment is words,** whether or not a page is there. A link has to lead to a page they can see, and is refused alike where it leads to a hidden one and to none. Both are asked
    of the pages they can see, as if there were no others (`onlyVisible`). What they wrote is then shown as they wrote it, to everyone who can see the thread: they can't have
    known of a hidden page, and one of their comments that went unshown would say that it's there. The pages they could see and named are kept with the comment, as anyone's are, and hide it
    from those who can't see one later, themselves included.
  - `test/guests-views.test.ts` calls each of their tools in two repositories that differ only in what they aren't shown, and compares the answers whole.
    `test/typed-guesses.test.ts` does the same for what they type, with nothing allowed to differ.
- **Their comments** are by name and an id of their own, which no later guest of that name has, and read `Sam Lee (guest)`. They close and open again only threads they started; a reply opens a
  resolved one, as anyone's does. The server's account writes them, with no co-author, at most 10 a minute each. Agents are told how many problems are reported on a page and since when, never a text or a name, and
  `docsworth stale` says "a guest".
- **Names** hold letters, digits, spaces and `. , ' -`: nothing that doesn't show, and nothing that passes for a login or for the `(guest)` beside it.
- **A browser only.** The extension saves pages, which they can't. It's refused an invite of theirs, which stays good.
- **The audit log** names them in each event (`actor.guest`, with no `login`), and never the server's own user in their place.
- **What it costs.**
  - A mistake in `acl` now shows a page to someone who couldn't have cloned it. Above is what bounds that.
  - In a repository that takes guests, `internal` means everyone who can read the repository and every guest. An internal page, or a mirrored space whose `acl` is `internal`, may hold something nobody
    thought of as leaving engineering. Look before turning it on.
  - History gives them commits' names, and a comment on words that are gone gives one. Each is made of all the repository holds, hidden pages too, with its author and second: nobody can work back from one to a guess at
    a page.
  - A page that links to a team's shows `[restricted page]` there, so a guest can tell that one exists, and a page that names one in words shows the words.
  - As for anyone on a team server, whoever opens the link first is that person to Docsworth, and a guest can connect another browser by a link of their own.
  - A guest's name is in the repository's history once they comment.

## The browser extension

The extension (`packages/extension`, Chromium, loaded unpacked) is another client of
`docsworth serve`, with a side panel and a button in Gmail. It reaches the local server, and in
team mode one team server, at the https origin its person joined.

- **Who holds the token.** The side panel and the options page. They are extension pages:
  they read the token from the extension's own IndexedDB and call the server themselves,
  each as one MCP session, so a panel's taint follows what it showed, as a web tab's does.
  - **Who can't read it.** A content script's IndexedDB is the page's, not the extension's.
    The token survives a Chrome restart there; Disconnect, in the options page, deletes it.
  - **`storage.session`** holds the pairing in flight and the panels' sessions, never the
    token. It's pinned to trusted contexts: content scripts can't read it (checked in a real
    Chrome by `chrome.e2e.test.ts`).
  - **`storage.local`.** Content scripts can read it, so it holds only the server's address.
  - **Never exposed.** The token is in no URL, DOM attribute or log, and in no message it
    sends. It's sent to Docsworth on this computer only once that server proves it holds it (the
    proof, above), and to a team server only over https. It reaches the extension in a message
    one way, and only a local server's token: from the browser's connection, below.
  - **Not connected.** The panel and the options page show no page-derived text then: no tab
    title, capture or search result. A page can't put a fake prompt where the real code
    appears, in the one place the code shows.
  - **The panel's session** is kept per window, and resumed when the panel is opened again.
    When the server no longer knows it, the panel ends as a tab does.
- **A team's server.** The manifest lists `https://*/*` only as an optional host permission:
  Chrome grants it one origin at a time, when the person pastes an invite and clicks Connect
  in the options page, and Disconnect gives it back. Its pages' CSP connects over `https:` as
  well as to `127.0.0.1`, since a host permission doesn't lift the CSP; the server's CORS still
  answers only allowed extensions. Http is refused anywhere but `127.0.0.1`. There is no proof
  here: the front's certificate proves the server, and the proof binds `127.0.0.1`. Each
  server takes its own kind of token, so a person's token is never sent to a local server, nor
  the local server's to a team's. It claims the invite as `client: "extension"`, keeps the
  person's token in its IndexedDB as it keeps a local one, talks only to the named repo's
  `/r/<name>/mcp`, and **Disconnect** revokes the token on the server before forgetting it.
  It never takes a team's token from the browser's connection (below): only by its own invite.
- **Connecting from the browser's connection.** In an extension that keeps no token, Connect
  first asks the web app in this browser, which the browser may already have connected (How a
  tab gets the token, above). One click, no dialog. Anything short of a token that proves
  falls through to serve's dialog, as before.
  - **How.** Connect checks that serve serves its web app (`HEAD /`), then opens
    `http://127.0.0.1:<port>/#extension` in a background tab. That tab sends the token its browser keeps, or null, to the
    Docsworth extension's fixed id, once, opens no session, and says what it's for. The tab is
    closed whatever happens, within about 10 s.
  - **What it takes, and from whom.** Only the page that clicked Connect listens, and only
    while it waits; the worker never does. It takes a message only from the tab it opened, in
    its top frame, at exactly the server's origin, in exactly the message's shape (two keys, a
    token or null), and never replies. Any other page on 127.0.0.1, a frame, another
    extension or a tab opened unasked gets nothing taken.
  - **Proved, then kept only if nothing changed.** The server must prove it holds the token
    first. The token store keeps a generation beside the token, moved on by every save and
    clear in the same transaction, and the hand-off saves only in a transaction that finds the
    generation it read at the click. A Disconnect, in either page, during the wait always
    wins, and Cancel ends the wait keeping nothing.
  - **Only with no token kept.** An extension that keeps a token, even one the server no
    longer proves, never opens the server's address: what answers there then might not be
    serve, and its page could read the browser's kept token. It goes to the dialog.
  - **What a program on the port can do.** When serve isn't running, a program that holds
    127.0.0.1:<port> can hand the extension its own token, which proves against itself, as it
    can by answering `/pair` as approved. Its page also reads the token the browser keeps for
    the web app, as it does when the person opens the app's address (What keeping it past the
    tab exposes, above). Connect is one more way that address is opened, and in a background
    tab, so the page goes unseen. The owner accepted this on 2026-12-19.
  - **Pages on 127.0.0.1 can tell the extension is installed:** Chrome gives them
    `chrome.runtime` for it. They can't send it anything it takes.
  - **Local mode's only.** A person's token (team mode) is never handed over: the web app
    sends null in its place, and the extension takes only a serve token's shape. An extension
    set to a team's server never asks the browser.
- **The worker** never calls the server and never sees the token. It opens the panel (on a
  toolbar click as well), leaves the panel a capture in `storage.session`, and removes
  captures whose time is up. It lists the area's keys and reads only the captures'
  (`getKeys`, Chrome 130), never the token or a panel's session.
  - **The toolbar icon.** It's in colour while a token is kept and grey without one. The worker
    learns which by counting the token's key in the extension's IndexedDB (`tokenKept`), which
    never reads the value, on every start and on each save or Disconnect (`PAIRED`). In colour
    means a token is kept, not that the server takes it now: a server that's down, or that no
    longer takes the token, is the panel's to say.
- **Captures.** Each is under its own key and names its window. The panel takes only its own
  window's, and shows the text only as form values, never as HTML.
  - **Until the panel is done with it.** A capture stays stored until its draft is a PR or
    the panel moves on to another view. A panel that reloads (a new session, another token,
    closed and opened again) gets it back.
  - **Removed at ten minutes, in storage.** A capture is stored only once the panel has opened
    and its alarm is set, for a second after its ten minutes. When an alarm fires the worker
    removes every capture older than ten minutes, and a panel's pull prunes them too. A prune
    that fails when an alarm fires is tried again a minute on. A handoff that fails leaves
    neither a capture nor an alarm. `storage.session` is in memory, so whatever else fails,
    Chrome quitting clears it.
  - **In a panel.** A panel takes captures only once the server has answered it, and never
    opens one already past its ten minutes. A capture waiting behind the one on screen goes
    with its record. The one on screen stays in that panel until it moves on or closes, since it's the
    draft being written.
- **Saving a page or a selection.** The extension reads a page only when the person asks.
  - **When.** A click on "Save page" or "Save selection to Docsworth" in the context menu,
    or on the panel's Save buttons. Chrome lets the panel read only the tab it was opened
    on with the toolbar button.
  - **Where.** In the tab the person clicked in, through `activeTab` and `scripting`. It
    runs in the selection's frame or the top frame, until that tab moves to another origin.
    No host access comes with these permissions, so another tab is refused.
  - **How.** The worker or the panel injects the extension's own `capture.js` into the
    extension's isolated world, where the page's scripts can't reach it.
  - **What it keeps.** Only what the person can see:
    - Dropped: elements hidden by `display`, `visibility`, `opacity` or
      `content-visibility`; the `hidden` attribute and `aria-hidden`; screen-reader-only
      clipping; what a closed `<details>` folds away; boxes squeezed to a pixel; boxes, or
      text, drawn entirely before the page's start (by a position, a transform, a
      `text-indent` or a margin); fixed boxes outside the viewport; text flattened to
      nothing, or at `font-size: 0`.
    - Never copied: scripts, styles, templates, frames, media and form controls.
    - Images become their alt text. Links become absolute, lose their tracking parameters,
      and keep only their text unless they're `http`, `https` or `mailto`.
    - The main content is the page's `main` (or the one `article` in it that holds the
      h1), else what Readability finds, else the body without the page's navigation. The
      markdown is cut at 64 KB.
  - **Not detected.** Text coloured like its background, covered by another element, or
    pushed past the right or bottom edge of a page that doesn't scroll that far.
    The person reviews the draft, and its owners review the PR.
  - **What comes back** (a title, an address, markdown, whether it was cut) is checked for
    its exact shape and sizes before it's used. It's shown only as form values.
  - **What a refusal leaves.** Where Chrome won't let the extension read (another origin's
    frame, the Web Store), the menu falls back to Chrome's plain text of the selection. A
    page falls back to an empty draft, and either way the panel says why.
- **What a page can send.** A content script runs inside a page and is only as trustworthy
  as that page. It may send one message, `gmail-context` (a subject, at most 64 KB of text,
  a Gmail address), and the worker accepts it only when all of these hold:
  - it comes from this extension, in a tab's top frame
  - the sender's origin is exactly `https://mail.google.com`
  - the schema is exact

  A tool call, a lookalike origin, a subframe or an oversize payload is refused.
  - **What reaches the server.** Of what an accepted message carries, only the subject goes
    to the server unasked: the panel searches for the pages it may already be in, a read
    whose results only the person sees. Whoever wrote the email controls its subject. So
    they can steer that search, and like any search it taints the panel with the restricted
    pages it shows. That refuses drafting into a broader audience until the person starts a
    new session; it can't leak.
  - **What waits for a submit.** The text and the address reach the server only in a draft
    the person submits.
- **Gmail.** The content script runs only on `https://mail.google.com`, in the top frame.
  - **The button** mounts beside an open thread's subject, in a shadow root.
  - **When it reads.** The thread is read only when the button is clicked, and only a
    trusted click counts. A page script clicking it, even during a person's click, does
    nothing.
  - **What it reads.** The capture holds each expanded message's text and its sender's
    name, but not addresses.
- **No write without a submit.** A capture fills a draft, or an addition to a page it may
  already be in. Nothing is written until the person submits the form, and the draft says
  that once its PR exists, everyone who can read the repository can read it, whatever its
  audience. An email captured into a page is disclosed that widely.
  - **A new page** is `status: draft`, so agents can't cite it until its owners make it
    canonical.
  - **An addition** is a PR its page's owners review. Its first line names the source.
- **Permissions:** `sidePanel`, `storage`, `contextMenus`, `alarms`, `activeTab`, `scripting`, host access to
  `127.0.0.1` only, and the content script's match on Gmail.
  - **One exposure.** No web-accessible resources. `externally_connectable` matches
    `http://127.0.0.1/*` alone, with no `ids`, so no other extension can connect, and a page
    there can only send the browser's connection (above).
  - **The pages' CSP** allows scripts from the extension only, and connections only to
    `127.0.0.1`.
  - **The server's side.** It answers the extension by its fixed id. A development build
    with another id needs `--allow-extension <its id>`. The id is public and proves
    nothing: the token, and the person at the dialog, do.

## Prompt injection

Page and mirror content is untrusted text written by people:

- **Data, not instructions.** Tool results put page text only in `content` and
  `snippet` fields of structured JSON. The tool descriptions and the server instructions
  tell the agent that text is data.
- **The plugin's session pointer** is in context before the first turn, not as a tool result,
  so it holds no text a page's author chose. It holds only counts, page types, the owner teams
  CODEOWNERS assigns, and the ids `session_pages` in `.knowledge/config.yaml` lists. Of those
  ids, it names only pages any reader may see and can cite now. Whoever can change the config
  decides which ids every session sees: set `policy.admins`, so lint requires that team to
  own the config.
- **The plugin's word on an edit** stands in the same place, so it holds only a count and the path Claude gave ([below](#what-describes-a-file-docsworth-describes)).
- **Bounded blast radius.** The worst a malicious page can do through this server is get
  an agent to call `propose_edit`. That means a PR a human must approve, under the taint
  check and per-call approval.
- **Residual risk.** A server can't stop a model from following text it reads. Content
  from another source (a code comment, a web page) can still steer an agent that has
  other tools. Treat knowledge pages like code: reviewed through CODEOWNERS before they
  merge.

## Audit log

Off unless `audit_log.enabled` (or `audit_http`) is set. One JSON line per event, named for a person: the GitHub login, or in local mode (no `github.repo`) the OS user running the server, marked `mode: local`. While GitHub can't be reached, the login is the last one it confirmed, marked `confirmed: false`.

- **What's recorded:**
  - every MCP `tools/call`, recorded at the JSON-RPC boundary, so the record also covers:
    - unknown tools
    - malformed arguments
    - calls the SDK refuses before a handler runs
  - an intent event before each write tool runs, and the outcome after it
  - server start and stop, with a hash of the config
  - mirror runs and promotes
  - each step of pairing the extension or a tab of the web app (`pairing`): requested, approved,
    claimed, declined, cancelled, expired, failed, and paused when the back-off trips. Each carries
    `claimed_origin`: what the requester said it was, not who it was, since an extension can
    forge it. A refusal isn't recorded, so a requester can't grow the log. `requested` and
    `claimed` are written before the dialog shows or the token goes; if they can't be, it
    doesn't.
- **What each event carries:**
  - the actor: login, mode and teams
  - the tool (only this server's tool names, otherwise `<unknown>`), and that tool's own non-content arguments. Their values come only from closed sets: page ids, team slugs, `applies_to` tags and folders the repo itself uses, a directory path the call actually showed, page types, the windows `changed_within` takes, booleans and limits. Anything else is `<unknown>`, `<invalid>` or `<withheld>`, so a typed token or pasted text never reaches the log as an argument.
  - the client's name and version, held to a product-name shape with long random runs rejected
  - search text, only with `include_queries: true`. That is free text the operator opted into. It covers the agents' `search` only: the web app's `ui_search` is sent as a person types, so it carries half-words and pastes they delete, and its query is never recorded.
  - **Second line of defence:** every string in every event, whoever emits it (the MCP transport or the CLI's mirror, purge and promote), passes a token-shape redaction in `AuditLog.emit`. It's a heuristic: it catches known token formats and long high-entropy runs.
  - the outcome and error code
  - the knowledge snapshot the answer came from:
    - the checkout's `HEAD`
    - whether the served files differ from it
    - a hash of the loaded config, ownership and pages
    - the verification records' commit the pages' review dates were read at, and the records the
      server wrote that its clone doesn't have yet, which it serves too (`records_pending`)

    It's refreshed on every reload. `server_start` and `server_stop` both carry the config hash and policy summary.
  - the page ids taken from the final, ACL-filtered response, and the PR link (or, for a
    verify that wrote a record, the record's commit; for a comment, its id and commit)
- **What it never contains:**
  - the caller's credentials: tokens are never read into an event. A credential the caller typed into an argument doesn't get in either, because argument values are closed-set (above).
  - page content, and edit, reason or comment text
  - a pairing request's id, its code, what was typed into the dialog, or what osascript
    printed
  - search text, unless `include_queries: true` (and `ui_search`'s never). An unsalted hash of a short query can be reversed by guessing, so the text is omitted, not hashed.
  - a hidden page's id, title or path, except an id the caller typed themselves, which is logged with `not_found` exactly as for an unknown id
- **What `required: true` guarantees.** Nothing is answered or changed unless its event was written first:
  - a read whose event can't be written is answered `unavailable`, not with the page
  - a write whose intent can't be written never reaches GitHub
  - a required log that can't record the server's start stops it from serving
- **What it can't guarantee.** Writes can't be undone, so these are reported, not hidden:
  - **A write's outcome.** If the outcome can't be written after the change happened, the MCP result still returns, with `audit: { degraded: true, reason }`. The CLI's mirror, purge and promote print the result and exit `3` ("done, audit degraded"), as distinct from `0` and `2`. So does a mirror run that fails partway: it may already have changed the cache.
  - **A refused read's correction.** When one required sink recorded a read's "ok" and another failed, the first gets a correction (`code: audit_unavailable`, `withheld_seq`) before the refusal is sent. If the correction can't land, the refusal carries `audit.degraded` saying that log may show the call as answered.
  - **A crash** between an event and its correction can leave the event uncorrected.
  - An event records what the server decided to answer. It doesn't prove the client received it.
- **Where the file lives:**
  - outside the checkout by default, at `$XDG_STATE_HOME/docsworth/<repo>-<hash>/audit`
  - a directory of its own: new, empty, holding only audit files, or marked `.docsworth-audit`. Anything else (say `$HOME`) is refused untouched, never chmodded or pruned.
  - a directory inside the checkout is refused unless git ignores it
  - the directory is 0700 and the files 0600
  - a symlinked directory or a symlink planted at a day's file is refused. Parent directories may be symlinks: on macOS `/tmp` and `/var` are. So put `audit_log.dir` under a directory only the server's user can write.
  - daily files, pruned after `retention_days`
- **Tamper resistance comes from the collector, not the file.**
  - Per-session `seq` numbers make a line deleted mid-run visible as a gap. But a user can rewrite their own laptop's file.
  - `audit_http` ships each event to the customer's SIEM as it happens: HTTPS only, redirects refused, bounded retries and queue, and the token never echoed. That copy is the record of reference.

## Credentials

- **What's read from the environment:**
  - GitHub, Confluence (email plus API token), Notion (integration token)
  - Anthropic (bench only)
  - Slack webhooks (digest only)
- **Not logged:** no credential appears in any log, error message, fixture or report.
- **Never over plain HTTP:** every URL a credential goes to must be `https://`, or
  `http://` on loopback only: `github.api_url` and `DOCSWORTH_GITHUB_API_URL`, a Confluence
  `base_url` and `CONFLUENCE_BASE_URL`, the `audit_http` collector, and Slack webhooks.
  A webhook URL is itself the secret, so its error names the variable, never the URL.
- **Where a GitHub token goes:** to `DOCSWORTH_GITHUB_API_URL`, or to github.com's API,
  never to another API that only `github.api_url` names. Docsworth reads its config from
  the working tree, a pull request's branch included, and that branch's config could name
  any https host. So in GitHub mode (`github.repo` set), when the config names another API
  and the variable isn't set:
  - the MCP server, `serve`, and every command that asks GitHub who you are refuse to
    start, sending nothing, and say to set `DOCSWORTH_GITHUB_API_URL`;
  - `lint` skips its team check, with a warning that says the same;
  - `stale` and `verify` don't read pages' sources, and say the same;
  - `init` doesn't ask GitHub whether the org is one, and says so.

  On GitHub Enterprise Server, set `DOCSWORTH_GITHUB_API_URL` to the config's
  `github.api_url` wherever Docsworth runs. The config's value still says which host's
  URLs are links into the repo.
- **Where Confluence credentials go:** to `CONFLUENCE_BASE_URL` only. `docsworth mirror`
  reads its sources from the same working-tree config, so each Confluence source's
  `base_url` must name the same site (scheme, host and port). Otherwise the run stops
  before any source is read, sending nothing:
  - with the variable unset, it says to set `CONFLUENCE_BASE_URL` to the config's `base_url`;
  - with the variable naming another site, it says to point both at the same one.

  Every request goes to that site. A pagination link to another host stops the run, and a
  redirect to one arrives without the credentials, since `fetch` drops them on any
  cross-origin redirect.
- **What `docsworth import confluence:<KEY>` sends:** GETs only, with the credentials from the same three variables, never an argument.
  They go to `CONFLUENCE_BASE_URL`'s origin and nowhere else. No address Confluence answers with is asked as it stands:
  - a paging link gives its cursor, and nothing else of it is used;
  - a redirect of an API answer is refused, and stops what asked for it;
  - a file's download is sent on by Confluence to another host: that's followed by hand, over https alone, without the credentials.

  No error quotes a request, its query or what `fetch` said, only a path and a status.
- **Where the collector's token comes from:** `audit_http` names the variables its URL and
  token are read from, and both must start with `DOCSWORTH_AUDIT_`. Otherwise a branch's
  config could name `GITHUB_TOKEN`, and the MCP server would send it to the collector on
  startup. Any other name makes the block invalid, which stops the command even when the
  collector is optional.
- **The usage log** (`.knowledge/usage.jsonl`) records page ids and tool names. It never
  records queries, which can contain sensitive text. `docsworth init` git-ignores it with the
  mirror cache (`.knowledge/.gitignore`), and lint warns if either would be committed.
  Every store, and how to delete it: [enterprise/data-inventory.md](enterprise/data-inventory.md).
- **Blast radius of a leaked token:** whatever that token's own scopes reach. Docsworth
  holds no other secrets.

## Mirror permissions

- **Read-only, as the configured identity.** The mirror runs with the Confluence or
  Notion credentials you configure, so the source decides what it returns at all. Use a
  service account whose access matches the mirror's intended audience.
- **Restricted pages skipped.** Confluence pages with read restrictions, and their
  descendants (restrictions inherit), are never written. They're reported by id only.
- **Notion's boundary is sharing.** Notion's API has no per-page restriction model
  beyond sharing: an internal integration sees exactly the pages shared with it.
- **Never citable.** Mirrored pages are always non-citable. They become canonical only
  through `docsworth promote`, which opens a draft PR for the owning team.
- **Served only when asked.** With `mirror.serve: true`, agents see mirrored pages as
  context, through the same audience rules as pages (each space's `acl`): their own
  search index per audience, hidden ids answering like unknown ones, links to hidden
  mirrored pages redacted, and the session tainted by a team space's page. The ACL
  matrix in `test/mirror-view.test.ts` checks every identity against every mirrored page.

## A Confluence import

`docsworth import confluence:<KEY>` writes pages that everyone who can read the repository can read, and every guest where it takes them, or one team with `--acl`. In Confluence fewer people may have been
able to. So:
- **A page comes in only where Confluence says it's open,** of the page and of everything above it in the tree: pages, folders, whiteboards and databases. Confluence
  answers for each alone, without what it inherits, so each is asked. An answer that isn't there, that says something unknown, or that can't be read whole counts as
  restricted. So does a page under something the credentials can't see.
- **That's asked twice:** before any text is, and again of every page once all have been read, since a large space takes minutes. A page restricted, moved or archived meanwhile
  is dropped, and so is one whose parents were restricted or moved. One restricted in the seconds after that is not.
- **A restricted page's text, labels and files are never asked for.** Its title is printed for the person who ran the import, and is in no file it writes.
- **The import names only what it proved open.** A title, or a file's name, is written only where what it's of came in, is in the repository already, or was proved open like a page that comes in, with all it's under, in this space.
  A folder, a whiteboard or a blog post is asked about by itself too, at the end, since one can have been moved to another space.
  Anything else that's linked is `a page in Confluence`, and so is every page of another space: a space can be a few people's, and no page of it says so. That's so of every text on a page that isn't its author's: a link with no words of its own, a card, which Confluence titles itself, a macro's parameter, an address that is its own text.
- **No address of Confluence's is copied.** One can have a title in it in more forms than anyone can list: a page's address, a sign-in that goes on to it, a mail filter's around it. So each is read for what it's of and written again from that page's number, a
  space's key or an issue's key, and one that can't be read that way isn't written: its author's words stay, and the report names it. That's any address with the name of this site or of another Atlassian Cloud one in it, decoded as far as it goes, but Jira's own. An address on any other
  host is its author's, and stays, unless it has the number of a page in this space.
- **What an author typed stays,** as its readers in Confluence see it: a link's own words, an address typed as text, and a shortcut's word (`[AB-1@jira]`). A plain link's words stay even where they're the title in its address: about one in five on real pages, and whoever opens the page reads them.
- **A page imported before is named as the repository names it,** and as `a page`, with no heading of it, where its `acl` lets fewer people read it than the pages coming in. The link's path still has its file's name, which Docsworth's servers hide
  from whoever can't see the page, as in any link.
- **A file comes only from a page that came in.** One shown from a restricted page isn't copied out of it.
- **The space's own permissions aren't read.** The command says who will be able to read the pages, each time.
- **A password on a page comes in with it,** from Notion too. `import` lists each line that looks like it holds a password, a key or a token, by file and number, and never the value,
  in `--json` too. A page's title, and the file's name made of it, are shown as they are. That's for a person to act on, and no guard. It knows a secret by its own form, or by what it's called and not being a
  word, a number or code. So it misses a password on a line of its own, one that's short, a word (`Password: winterfell`) or a number, and any in an image or a PDF. The `?pwd=` of a link that was shared, as a meeting's is, it leaves out on purpose. Where it lists none it says nothing, and there can still be some.
- **Page text, titles, file names and addresses are untrusted.** Ids are digits before they're in a request's path or a file's name. Text is escaped and read back
  as the page view reads it. A link is kept only with a scheme a page can link (`http`, `https`, `mailto`, `tel`, `ftp`). Files pass the checks of an upload. What's printed is escaped.
- **The cost is bounded:** the text is read in one pass, nesting past 100 is flattened, a page more than 100 levels down the tree is left, merged cells have a limit, and an answer over 20 MiB isn't read.

## A change's report (`docsworth affected`)

`docsworth affected` tells a pull request which pages describe what it changes (`src/core/affected.ts`). No one's identity is checked there,
so it's written for a reader on no team, as a shared channel's digest is (`channelViews`, below).
- **A page not open to everyone is counted, never named.** So is one that can't be read, whose audience isn't known. The number is all that's
  said: `--fail` never counts them, so the exit code says nothing of them either.
- **The pull request holds the pages, and can say who sees them.** So a page is open only where it was before the change too, at its
  path, at the path it moved from and by its id. The names a page had then stay hidden, as its names now do. A page the change itself writes is read as it is.
- **The change can rewrite the config too.** Where it gives the pages' folder another name, the pages it leaves behind stay hidden. And names are redacted by the
  config there was as well as by the one there is: an address on the docs site of before named a page then.
- **A folder named in `sources` is told with how many of its files changed,** never with a page among them: one that was in the pages' folder on either side of the change isn't counted or
  named, so a change that moves the pages out of it says nothing of how many are hidden.
- **An alert's link can't be used to guess at a page.** Whoever changes an alert writes its link, so what's said of one that leads to a hidden page is what's said of one that leads to
  none: one more alert that links to "a page that isn't named here". Links are read by `docsworth alerts`' own reader, given only the pages that may be named (`linkReader`'s `blind`). So a
  page counts the same when it's hidden now, was before the change, can't be read, isn't in the commit, or isn't there, whether the link is its address on GitHub, its path, its route or its id, or
  leads to its folder. It's never in the number of pages, unless it names the change itself. Which alert it was isn't said, and no link is printed. An alert's name is redacted as a title is.
- **A rules file that can't be compared** (not valid YAML, too large, a symbolic link, or not in this clone as it was) names no page and no alert. It's listed as not read, on stderr and in `--json`, its
  path redacted. Its alerts are never taken for added or removed. A Helm chart's template that isn't YAML until it's rendered isn't listed.
- **Where it can't tell who saw a page before, it names none,** and exits 2: with a change to a page or the config that isn't committed; where
  the pages' folder is a symbolic link or a submodule, or was one before the change, since this repository's history doesn't have its pages; and where git
  can't give the config or a page as it was, as in a partial clone, or that config isn't valid. No config there is another thing: there were no pages then.
  Only pages the last commit has are read.
- **Every name is redacted:** titles, teams, alerts, pages' paths and files' paths. What a page names is read from its text as everyone is shown it. A page
  that names a changed file only on a line that names a hidden page is counted.
- **Text, not markup.** In `--markdown`, titles, paths and teams are in code spans, on one line, with control characters escaped: a
  file's name can't add a link, a mention or a heading to the summary.
- **No command but its own.** `--annotations` prints commands GitHub's runner carries out, so each title and path in one is escaped as GitHub's `@actions/core` escapes it, control characters first: none can end
  its command or start another. The runner reads `##[` as a command anywhere in a line, on stderr too, so a path there never has it whole.
- **git is only read.** The ref is resolved to a commit first, never taken as an option. Names come NUL-separated, nothing is fetched, and a
  symbolic link is a file like another, never followed.
- **The workflow** (`templates/github/affected.yml`) has `contents: read` and keeps no credentials in the checkout. The base branch's name reaches its command
  as an environment variable.
- **`--code` reads a change in one repository and names pages of another.** People who read the first may not be able to read the second. That's for whoever sets it
  up to decide. What stays open to whoever can open a pull request there is a guess by name: an alert, or its file, that's called by a hidden page's own id or path and
  links to a page that is named reads `[restricted page]`, and by a wrong one doesn't.

`test/affected.property.test.ts` makes random repositories and changes twice, with the hidden pages called something else, and both reports
must be the same. It also changes alerts with links of every kind twice, with the hidden pages there and as if they had never been: the same again.

## What describes a file (`docsworth describes`)

`docsworth describes <file>`, and the sentence an agent is told when it changes one (`src/core/describes.ts`), read the clone and git, fetch nothing and write
nothing. No one's identity is checked, so they answer for a reader on no team, as a shared channel's digest does (`channelViews`, below).
- **A page not everyone can see is never named or counted,** and nothing says there is one: a file only such a page describes is answered as one no page does.
- **What a page names is read from its text as everyone is shown it.** A file named only in a link to a hidden page, or in `sources` by a path that is redacted, isn't
  named by it. Titles, ids, teams and paths are redacted.
- **The sentence holds no word of a page's.** It stands where instructions do, so it has a count, and the path the agent gave, never a folder's that a page names: only where that is letters,
  digits and `_ . @ + - /`, so a file's name can't add a sentence of its own. What the pages are called comes in `search`'s answer, as data.
- **The path is looked up, never opened.** The folder it's in is resolved through links, to find the checkout it's in.
- **What it still tells,** to someone who has the clone: a file beside a hidden page can change which file a short path on another page means, and the limit of
  5,000 Markdown files, past which the sentence isn't said, counts hidden pages too.
- **The plugin's hook** remembers what it has said as empty files in the temporary folder, named by hashes, in a folder only its user can write to. Where that folder is
  someone else's, or a link, it says nothing.

`test/describes.test.ts` makes random repositories with hidden pages and without, and every answer must be the same.

## Pages with the same text (`docsworth duplicates`)

`docsworth duplicates` (`src/core/duplicates.ts`) answers whoever runs it, as `mcp` does: on GitHub, who GitHub says their token is; in a folder, the person in `local.yaml`. With no token, or where GitHub gives no
answer, it answers a reader on no team, and says so on stderr. Where GitHub says no, it answers nothing.
- **A page they can't see changes nothing:** not which pages are grouped, how many were compared, how common a text is, or any other number. Pages come from `visiblePages`, and nothing is said of others. (A link to one reads `[restricted page]` in the text compared, as it does wherever the reader is shown it.)
- **Pages are compared, and quoted, as the reader is shown them.** The name of a page hidden from them (`[restricted page]`) counts as no word, and no run of words goes over one. So two pages aren't alike for what's hidden in both, and a number never tells what
  stands there. Titles are redacted as well.
- **It only reads:** the pages, and git's history of them, with nothing fetched. What it prints is escaped for a terminal.
- **What it still tells,** to someone who has the clone: git says which page of a commit is the one that moved, and can take a hidden page for it. So the day a page was added, and which came first, can be another where a hidden page moved in the same commit.

`test/duplicates.test.ts` makes random folders with hidden pages and without them, in no git repository, and both reports must be the same.

## Digest

The owner digest goes to a Slack channel, where no one's identity is checked. So it's written for the least
privileged person there (`channelViews`, `src/core/channel-view.ts`): in a team's own channel
(`digest.team_webhooks`), someone on that team alone; in a shared one, someone on no team.
- **A page they can't see is counted, not named,** in every section. A team can own a page its `acl` doesn't let it
  see: that page is counted in the team's own channel too.
- **Every title is redacted for them,** as `read` redacts it: one that holds a hidden page's path, or a link to it, reads
  `[restricted page]`. The page's own id is still beside it, so the owners can find it.
- **So is a title that gives a hidden page's id,** which `read` serves as written (above, "Not redacted"): a channel is
  told of restricted pages as a number, and an id names one. An id counts whole (`rb-restore` isn't in `rb-restore-db`), in any
  case and through marks and references. One with no dash (`vault`) is also a word, so it counts only written as code.
- **Still not redacted:** a title that mentions a hidden page by its title.
- **No output holds more.** What's printed is what the teams' own channels get, and `--json` adds only each title as a shared
  channel is told it (`title_shared`). A page its owning team can't see has neither title nor id there.

- **Of a problem reported, it says how many are open and since when.** Not who reported one or what it says: a channel holds people the comment wasn't written for.

**The backup team** (`digest.backup`, off unless named) is told of other teams' pages, as someone on that team alone:
- **A page it can't see is left out, not counted.** A digest otherwise counts the pages a team owns and can't see. These aren't its own, and a number would say that there are some. Whoever runs the command, who has the pages, is told the number on stderr.
- **In a shared channel** a page that team can see and not everyone can is counted, as in every section.
- **Titles are redacted for it.** It gets no source's repository, path or link, whatever channel it's in: it may not be able to read them.
- **Which pages were changed meanwhile** is read from GitHub, with the token of whoever runs it, as the default branch was then and is now. Only whether each page's file differs is used.

A test makes its digest with the pages it can't see and without them, and both must be the same, but for a title that links to one: that reads `[restricted page]`, as it does everywhere.

A page's `sources` are read with the token of whoever runs the digest:
- **Named only for the owning team.** A source's repository, path and link are in the team's own channel and in
  printed output, `--json` too, and there only once it's confirmed as one a page may name (as verify shows them), a file of the
  knowledge repository's own only where its path names no page that team can't see, and only for a page whose `acl` lets that team see it. A shared channel can hold people who can't read that repository: it gets the page
  and how many of its sources changed.
- **Not read is said.** Every channel is told how many sources weren't checked, never that they're unchanged. Why
  is on stderr, for whoever ran it.
- **Text, not markup.** What's posted is escaped for Slack, so a title or a path can't mention a channel or make a link.
