# Security model

What Docsworth protects, how, and what it does not.

For a security review, start at [enterprise/README.md](enterprise/README.md): the deployment
modes, the checklist, who is responsible for what, and a pre-filled questionnaire.

## Who decides what a caller sees

| Mode | When | Caller identity | Sees | Can write |
| --- | --- | --- | --- | --- |
| GitHub | `github.repo` set | The caller's own token (`GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`) | `internal` pages plus pages whose `acl` is a team they're on | Opens PRs if the token has push access |
| GitHub, no token | `github.repo` set | none | **Nothing.** The server refuses to start. | no |
| Local-only | no `github.repo` | the filesystem user | `internal` pages only; team pages stay hidden | no |

- **Startup fails closed.** If the token can't prove access to the repo (401, 403, 404,
  network error), `docsworth mcp` exits instead of falling back to anonymous.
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
- **Deprovisioning** comes in two parts:
  - **Removal from the org,** which SCIM or EMU usually drives: the token loses repo access. Writes stop at once, because they re-check live. Reads stop when the cache window ends, or at once after any failed live check.
  - **Removal from a team,** which needs IdP group to team sync configured in GitHub: that team's pages are hidden once the window ends.

## Roles and policy

Roles are derived from GitHub and `policy:` in `.knowledge/config.yaml`. None are stored.

| Role | Who | May |
| --- | --- | --- |
| Reader | anyone whose token can read the knowledge repo | search, read, list, stale and check_pr: `internal` pages, plus their teams' pages |
| Contributor | push access, and `policy.tools.propose_edit` (if set) names one of their teams | open edit PRs |
| Owner | member of a page's `owner_team` | open verify PRs for that page |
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
  error, so writes can't be used to probe for hidden pages.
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
    whole. Paths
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
    closes it), so the lines go from the first block holding raw HTML, if it's higher;
    above it, CommonMark's output leaves no tag open. Below a line the first pass changed, the lines go
    from that start wherever it is: a link replaced from inside its label can leave the
    label's start a block above, and a blanked definition can make the rest of its
    paragraph an HTML block. In a text with a lone carriage return, which CommonMark and a
    browser read as a line ending but the sweep doesn't, the lines go from that start too.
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
    in fullwidth or percent-encoded don't matter) counts the same way, as a link,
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
- **Mirrored pages** are read through the same redaction, so a wiki page's GitHub URL to
  a hidden repo page reads `[restricted page]` too. Links to hidden mirrored pages get
  the same fail-closed sweep, by page id: Confluence `/pages/<id>` (the editor's
  `/pages/edit-v2/<id>` too, and an id with leading zeros), `pageId=`, tiny links (padded
  with `A`s too), and Notion ids, read through markup characters (a destination shows
  `/pages/**900**` as written, on hover), in every view the sweep reads. A Confluence page is
  also read by its space and title, `/display/<space>/<title>`, on any host or none. Each is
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
    as routes on a docs site, 0 leaks. It fails past 0.5% over-redaction.
  - Every rule of the sweep fails a test when it's deleted.

## `acl` isn't confidentiality

GitHub permissions are per repository. Anyone who can read the knowledge repo can read an
`acl: security` page's markdown with `git clone`. The `acl` field controls what the MCP
server serves to agents: it reduces need-to-know exposure through agents and keeps
team-only procedures out of other teams' answers. **Confidential material belongs in a
separate repository** whose GitHub access matches its audience, served by its own
`docsworth mcp` instance.

## Writes

- **PRs only.** `propose_edit`, `verify` and `draft_page` read the file at the default branch, create
  a new `docsworth/<verb>/<id>-<timestamp>` branch, commit to it with an explicit `branch`
  parameter, and open a PR.
  - The GitHub contents API writes to the default branch when `branch` is omitted. The
    test fake treats any mutation without an explicit non-default branch as a violation.
  - If a step after branch creation fails, the branch is deleted.
  - **A change of several files is one commit** (a move, attachments, or a change added to an
    open PR), built with the Git Data API: a blob per file, a tree, a commit. They are objects
    no ref reaches, so a failure part-way changes no branch. Then the one ref the write changes:
    a fresh `docsworth/propose/…` branch created at that commit, or the caller's own PR head,
    moved fast-forward only (`force: false`). Every read is pinned to the commit it builds on.
    The test fake records a violation for a `PATCH` of a default branch, of a ref neither the
    flow created nor the head of an open PR the token's user opened, or without `force: false`.
- **Moving a page** (`propose_edit` with `move_to`). One PR moves the file, and everything under
  its `<stem>.assets/`, to a path under the knowledge root. The page keeps its id.
  - **The destination** is checked on the default branch, before anything is written: a safe
    alphabet, `.md`, nothing at it or at its `.assets/`, no file where a directory of it goes, and
    CODEOWNERS giving it to the page's own team. A destination a page the caller can't see holds
    is refused as "already exists", which says a file is there. Push access reads the whole
    repository, so their clone says so too, but it's weaker than `draft_page`'s random names (the
    owner's decision, 2026-12-10).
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
- **Verify re-reads the page it writes.** `verify` checks the page as the server's
  checkout has it: visible to the caller, owned by their team. The page on the default
  branch, which the PR changes, must have the same id, owner and `acl`. If it doesn't, the
  tool refuses with nothing from that text, and says to update the checkout.
- **Sources are read with the caller's own token.** Verify reads a page's `sources` in
  other repositories with the caller's token, sent only where any token goes (Credentials).
  So it learns nothing the caller can't already read.
  - A source's repository and path are shown, in the result and the PR body, only once the
    repository is confirmed as another one than the knowledge repo, by id, which a rename
    keeps. A page in the knowledge repo is never read or named this way.
  - Paths go into the PR body as code spans, which render nothing but their text.
  - A result that reports sources taints the session, as reading the page would: what it
    says of them is the page's.
- **Protected fields.** `propose_edit` refuses to change `id`, `owner_team`, `acl` or
  `last_verified`. Otherwise an agent PR could quietly move a page to another team or
  widen its audience.
- **Pages with hidden links.** On a page that links to pages the caller can't see,
  `propose_edit` takes only `edits` (no whole `body` or `content`, and no polish), so an
  edit written from the redacted view can't overwrite or drop a link it never showed.
  That's checked before anything is applied. Edits still match against the real file,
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
- **Frontmatter fields.** `propose_edit` with `frontmatter` sets a page's `title`, `type`,
  `status`, `review_every` or `description` on the file as it is on the default branch. The
  caller sends values, never YAML, and gets none back:
  - `supersedes`, which can name hidden pages, stays in the file and in no answer;
  - a refusal names fields, never values or the YAML (a parser's message can quote the
    source);
  - the PR's body lists the fields' names only;
  - the audit log records the names, not the values.

  The server reads the result back before writing it. Each field must read as given, and
  every other field as it was, so a title can't add or change another key (`acl` above all).
  `ui_page` shows the title and the description through the same redaction as the body,
  and says when either was redacted, so the form shows it read-only. Through `frontmatter`,
  a title or description that links to a page the caller can't see can't be replaced (or
  the description removed) by them: it's checked as the default branch has it.
- **New pages.** `draft_page` names the page itself, with 12 random hex digits in its id
  and file name, so it can't be aimed at a hidden page to learn that one exists there.
  A name that turns out to be taken is retried with a fresh one and never named.
- **Polish.** `polish: true` adds a structural guard; see the format spec.
- **Owner-only verify.** `verify` (which bumps `last_verified`) checks membership of the
  page's owner team live.
- **Taint check.** Once a session has read a page whose `acl` is a team, `propose_edit`
  (and `draft_page` to create one) refuses to write into a page with a different
  audience. This closes the "read the security runbook, paste it into a public page's
  PR" path.
  - It's per session and coarse: it blocks some legitimate edits. The refusal says why,
    and the user can make the edit in a fresh session.
  - `ui_page` also taints with each team's page that the text it shows names, the title
    and description included, in any form redaction reads (a Markdown link, an HTML
    anchor, a URL, a path), mirrored pages too. For each team the caller is on (the only
    way to see that team's pages), it asks whether the text reads differently to a reader
    without that team: one redaction per team. The listings (`list`, `search`, `stale`,
    the overview and the graph) taint with the pages they list, not with what those
    pages' titles name, as `read` taints with its page and not with what its text names.
- **Human approval.** The Claude Code plugin never pre-approves the write tools, so
  Claude Code asks before every `propose_edit`, `verify` or `draft_page` call. Nothing reaches the
  default branch without a human merging the PR, and CODEOWNERS makes that human a
  member of the owning team when branch protection requires code-owner review.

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
- **How a tab gets the token.** Three ways, and each tab keeps it in its session storage:
  - **The printed link.** The URL `serve` prints carries the token in its fragment, which
    browsers never send to a server. The app moves it to session storage, and out of the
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
      If the claim fails, a token the tab already kept still works; without one, the tab shows
      the connect screen.
  - **A paste.** A tab without a working token shows a connect screen. It takes the printed
    link, the line it's in, or the token.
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
- **Pairing the extension.** The extension gets the token without anyone pasting it:
  - **The routes.** `POST /pair`, `/pair/status`, `/pair/cancel` and `/pair/prove` need no
    token. Their `Origin` must be present and be the Docsworth extension's or one given with
    `--allow-extension`; their bodies are at most 1 KB, arriving within 5 s; nothing they
    answer is cached.
  - **The dialog.** `POST /pair` makes serve show a native macOS dialog, through
    `/usr/bin/osascript` with the script on its stdin, never in a command line (another
    account can read those). Not now is its default and cancel button, so Return and Escape
    decline, and Allow takes a click. It asks for the 4-character code the extension shows,
    and never shows it. Approval is read only from osascript's output:
    Allow, not given up, and the code typed. No route, flag or environment variable
    approves. Off macOS, `POST /pair` answers 503; on a Mac with no display, the request ends
    `failed`. Either way the extension falls back to pasting the link.
  - **Limits.** One request at a time. After three requests in a row end without approval,
    pairing pauses for 10 minutes; pasting still works.
  - **The token** goes once, to whoever polls with the request's id: 128 random bits, sent
    only in request bodies, and only to the extension that asked.
  - **Who can't pair without a person typing the code into the dialog:** websites; browser
    extensions, including one that forges the Docsworth extension's `Origin`, since none can
    click a native dialog; programs under another account, or sandboxed without the
    Accessibility permission.
  - **What remains.** A requester sees its own code, and can show it somewhere convincing: a
    lookalike extension's panel, a web page, an app's window. A person who types it pairs
    that requester. The dialog says to type a code only after clicking Connect in the
    Docsworth extension. And at the moment of Connect the extension holds no secret, so it
    trusts whatever answers on the port then, as a pasted link is trusted.
  - **Keystrokes can reach Allow.** With macOS keyboard navigation turned on, Tab Tab Space
    and Shift-Tab Space each pressed Allow (recorded on macOS 27), and a dialog can have
    focus behind a full-screen window. Approval still needs the code in the field, so
    keystrokes meant for another window pair nothing unless they type that code first.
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
  close after 30 minutes. A closed tab never tells the server, so a full server makes room
  for a new one by closing the session idle longest, never one with a request in flight.
  All sessions share one load of the repo; taint is each session's own.
- **The same rules.** The tools are the stdio server's, plus the web app's views, which exist
  only on HTTP sessions: `ui_capabilities`, `ui_overview`, `ui_graph`, `ui_tree`, `ui_pages` and
  `ui_backlinks` answer to the `list` policy; `ui_page`, `ui_history`, `ui_gone`,
  `ui_sources`, `ui_attachment` and `ui_pr_page`, a page's own, to `read`. They work over `visiblePages(identity)`, resolve an id
  so a hidden one reads like an unknown one, and are audited at the JSON-RPC boundary like every
  tool: a required audit sink that fails withholds their answer. People's search, `ui_search`,
  is HTTP-only too and answers to the `search`
  policy: `search`'s ACL and citation gate, plus the last word completed as it's typed, one
  typo forgiven and quoted phrases, which agents never get (their `search` answers as it
  did, held to recorded answers by a test). A completion or correction is drawn only from
  words in pages the caller can see, so a hidden page's vocabulary neither appears nor
  crowds a visible word out, and a word as typed is marked only if a visible page holds it.
  It returns no score; its order, like `search`'s, still weighs words by how many pages of
  every audience hold them (IDF). The graph has no edge to a hidden page; `has_restricted_links` says a page
  has one exactly as `read` shows a placeholder for it. The editor's `ui_link_targets`, the pages its `[[`
  offers, lists only visible pages that every reader of the edited page can see as well:
  internal ones and that page's own audience (internal only for a new page, whose audience
  can still change). It leaves out a page whose title, as the caller sees it, names a page
  outside those audiences. A suggestion's title is written into the page as its link's text,
  for all its readers, and showing a title taints the tab, which would refuse the PR on a page
  of another audience. So it taints with nothing the edited page didn't already. A link to any
  other page can still be typed by hand, and shows its readers the placeholder. The editor's
  `ui_page_prs`, answering to `read` as `check_pr` does, lists the open Docsworth PRs that change
  a page the caller can see: Docsworth's by `check_pr`'s own test of a PR's shape and file count,
  and changing the page by one of the PR's own files, never by its branch name. Each is said by
  number, link, kind, opener and date: no title, branch or other file, which could name a page
  the caller can't see. A hidden id is refused as an unknown one before GitHub is asked, and the
  answer taints with that page alone. The overview also counts the files
  under the knowledge root that aren't valid pages, whatever their audience, and names
  none of them: a count, so a person knows something is missing and runs `docsworth lint`.
  Anyone this server answers can read the repository's files anyway (the owner's decision,
  2026-11-12).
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
- **The web app.** It keeps the token, and its MCP session id, in that tab's session storage,
  or in memory where the browser blocks that storage (the tab then works until it's reloaded).
  The edit and capture screens keep an unsent change there too, as a draft per page, so a reload
  doesn't lose it: never in local storage, which outlives the tab. A new token drops every draft.
  A draft is offered back only in the MCP session it was kept in (a reload keeps the session), and
  an edit's only against the exact text and audience it was made from, which it keeps a
  fingerprint of, not the text. Otherwise it can only be discarded, and none of its text is
  shown: a new session (the last one expired, or the server restarted) holds none of the old
  one's taint, which would have refused a PR carrying what was pasted then. So that idling
  doesn't end it, a screen holding unsent changes pings its session every 10 minutes (an MCP
  ping: no tool runs, nothing is audited). A draft opened as a PR, or cancelled, is removed.
  A tab duplicated from it, or opened from it, starts with a copy of that storage, and so
  shares its session and its taint: that is stricter, never looser. When the server no longer
  knows a tab's session (idle for 30 minutes, reclaimed for another tab, or restarted), the tab doesn't carry on in a new
  one, which would hold none of its taint: every call, a write included, is refused until the
  page reloads and reads its views again. The one exception is a reloaded tab whose kept
  session had expired, which has shown nothing yet. A token pasted into the connect screen
  starts a new session too: the app starts again from nothing, as a reload does. Each view asks only for what it shows (`ui_page` for a page with the ids of the visible
  pages it links to, `ui_graph` for one team or all), so a tab is tainted only by what it
  opened. Quick open (Cmd-K, Ctrl-K elsewhere) lists every visible page, by `list` once
  per page type, the first time it opens in a tab and again in the background on later
  opens, never at startup; the search page asks `ui_search` as the person types. Each
  taints the tab with every page it returns. Matched words are marked from ranges the
  server sends, sliced into text nodes; no page text becomes HTML. Page markdown renders through commonmark.js in safe mode after its tree is
  rewritten: images become links (nothing is fetched), relative links route in the app only
  to visible pages, and only http, https and mailto stay links. Tables are rebuilt from
  fixed tags; their cells pass through the same rewriting and safe mode. Docusaurus's
  admonitions (`:::tip` … `:::`) become boxes of fixed tags, keyed by its nine types and drawn
  with CSS icons (no SVG in the page). A box is built by moving blocks commonmark.js already
  parsed, never by parsing text again, so its links, images and `[restricted page]`
  placeholders are the page's own nodes, under the same rewriting and safe mode; a fence that
  can't be proved against the page's source leaves the box, or the page, as text.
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
  - **Exposed to extensions that reach 127.0.0.1 pages.** While the web app is open, an
    extension that can script `127.0.0.1` pages can read its token from that tab's session
    storage, and one with `webRequest` and `extraHeaders` access to `127.0.0.1` can see its
    `Authorization` header (tested in a real Chrome).
- **The wiki views** (the sidebar, the index, a page's rail, recently changed):
  - **What they taint.** Each taints the tab with the pages it returns, and with the teams
    whose pages a title it shows names (a title can link to a page of a team the reader is on),
    counted on what it returns, never on what it chose from.
  - **Editing stays possible from the tab you read in.** The tree's folders the app opens by
    itself, a page's backlinks and recently changed list at first only pages of internal or the
    current page's audience whose titles name no other team's page, and the tree only the folders
    holding one: they taint nothing new. They count the rest. "Show N more" asks for them, and
    they taint, a folder holding only a team's pages with that team.
  - **History has no commit subjects.** A subject can name a hidden page, so a page's history
    is a date, an author and a sha. The list stops where an older version at that path is
    another page, one the reader can't see, or the page for another audience than today's, whose
    commits would draw what that audience saw.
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
  - **Gone files come from the page as its reader is shown it,** by `freshness`'s rule (each
    reference dated by its line). A file named only inside a link to a hidden page names nothing.
    A line is dated only where redaction left it as it is, matched to the one line of the file
    with that text; a reference on a line redaction changed is checked at the page's newest
    change alone, and the rail says so. A file named in a link to a team's page the reader sees
    taints the tab with that team, as the page view does.
  - **Sources** are read with the caller's own token, as verify reads them. A source's
    repository and path are shown only once its repository is confirmed, by id, as another one
    than the knowledge repo; with no `github.repo` there's nothing to confirm against, and
    nothing is read. Reads are kept per GitHub user, never shared between users.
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

## The browser extension

The extension (`packages/extension`, Chromium, loaded unpacked) is another client of
`docsworth serve`, with a side panel and a button in Gmail. It reaches only the local server.

- **Who holds the token.** The side panel and the options page. They are extension pages:
  they read the token from the extension's own IndexedDB and call the server themselves,
  each as one MCP session, so a panel's taint follows what it showed, as a web tab's does.
  - **Who can't read it.** A content script's IndexedDB is the page's, not the extension's.
    The token survives a Chrome restart there; Disconnect, in the options page, deletes it.
  - **`storage.session`** holds the pairing in flight and the panels' sessions, never the
    token. It's pinned to trusted contexts: content scripts can't read it (checked in a real
    Chrome by `chrome.e2e.test.ts`).
  - **`storage.local`.** Content scripts can read it, so it holds only the server's address.
  - **Never exposed.** The token is in no URL, message, DOM attribute or log, and it's sent
    only to a server that proves it holds it (the proof, above).
  - **Not connected.** The panel and the options page show no page-derived text then: no tab
    title, capture or search result. A page can't put a fake prompt where the real code
    appears, in the one place the code shows.
  - **The panel's session** is kept per window, and resumed when the panel is opened again.
    When the server no longer knows it, the panel ends as a tab does.
- **The worker** never calls the server and never sees the token. It opens the panel (on a
  toolbar click as well), leaves the panel a capture in `storage.session`, and removes
  captures whose time is up. It lists the area's keys and reads only the captures'
  (`getKeys`, Chrome 130), never the token or a panel's session.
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
  - **Nothing exposed.** No web-accessible resources and no external connections.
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
- **Bounded blast radius.** The worst a malicious page can do through this server is get
  an agent to call `propose_edit`. That means a PR a human must approve, under the taint
  check and per-call approval.
- **Residual risk.** A server can't stop a model from following text it reads. Content
  from another source (a code comment, a web page) can still steer an agent that has
  other tools. Treat knowledge pages like code: reviewed through CODEOWNERS before they
  merge.

## Audit log

Off unless `audit_log.enabled` (or `audit_http`) is set. One JSON line per event, named for a person: the GitHub login, or in local mode (no `github.repo`) the OS user running the server, marked `mode: local`.

- **What's recorded:**
  - every MCP `tools/call`, recorded at the JSON-RPC boundary, so the record also covers:
    - unknown tools
    - malformed arguments
    - calls the SDK refuses before a handler runs
  - an intent event before each write tool runs, and the outcome after it
  - server start and stop, with a hash of the config
  - mirror runs and promotes
  - each step of pairing the extension (`pairing`): requested, approved, claimed, declined,
    mismatch, cancelled, expired, failed, and paused when the back-off trips. Each carries
    `claimed_origin`: what the requester said it was, not who it was, since an extension can
    forge it. A refusal isn't recorded, so a requester can't grow the log. `requested` and
    `claimed` are written before the dialog shows or the token goes; if they can't be, it
    doesn't.
- **What each event carries:**
  - the actor: login, mode and teams
  - the tool (only this server's tool names, otherwise `<unknown>`), and that tool's own non-content arguments. Their values come only from closed sets: page ids, team slugs and `applies_to` tags the repo itself uses, a directory path the call actually showed, page types, booleans and limits. Anything else is `<unknown>`, `<invalid>` or `<withheld>`, so a typed token or pasted text never reaches the log as an argument.
  - the client's name and version, held to a product-name shape with long random runs rejected
  - search text, only with `include_queries: true`. That is free text the operator opted into. It covers the agents' `search` only: the web app's `ui_search` is sent as a person types, so it carries half-words and pastes they delete, and its query is never recorded.
  - **Second line of defence:** every string in every event, whoever emits it (the MCP transport or the CLI's mirror, purge and promote), passes a token-shape redaction in `AuditLog.emit`. It's a heuristic: it catches known token formats and long high-entropy runs.
  - the outcome and error code
  - the knowledge snapshot the answer came from:
    - the checkout's `HEAD`
    - whether the served files differ from it
    - a hash of the loaded config, ownership and pages

    It's refreshed on every reload. `server_start` and `server_stop` both carry the config hash and policy summary.
  - the page ids taken from the final, ACL-filtered response, and the PR link
- **What it never contains:**
  - the caller's credentials: tokens are never read into an event. A credential the caller typed into an argument doesn't get in either, because argument values are closed-set (above).
  - page content, and edit or reason text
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

## Digest

The owner digest names restricted pages only in a team's own Slack webhook
(`digest.team_webhooks`). Sent to a shared channel, they're counted, not named.
