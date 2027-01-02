# Docsworth — agent context

A git-native knowledge layer for coding agents. The CLI is `docsworth`, and `docsworth mcp` is the
stdio MCP server. It lints team-owned markdown pages, enforces review SLAs, applies a
citation gate, and writes only through PRs. It must never leak a page across its ACL,
and it must never write to a default branch.

## Commands

| What | Command | Healthy output |
|---|---|---|
| Verify | `npm test` | core (`test:core`): `tsc --noEmit` silent, then every test file and test passed, none failed or skipped; then the web app (`test:web`): the typecheck and tests of `packages/ui`, `packages/web` (the view tests drive the real `serve` CLI, and the edit-flow tests core's write path with a fake GitHub), and `packages/extension` (its panel tests drive the real `serve` CLI too, and `chrome.e2e.test.ts` drives a real Chrome, connecting through Connect and serve's dialog (answered by the test, never shown): `CHROME_PATH` or the usual install paths, skipped with a warning without one, a failure in CI); exit 0. Core's suite builds, packs and installs the real tarball (`test/package.test.ts`) |
| What CI runs | `node scripts/ci-plan.mjs` · `npm run test:repo` | On GitHub, the first prints why and then the jobs for the change: everything, but for what the change can't reach, and nothing on main where the pull request's run passed on the same change. Here it says `everything`. A new kind of file needs everything until `reach` in that script knows it. `test:repo` is core's tests of the repository's own files, which run where the rest of core's needn't: a new test that reads a file outside `src/` and `test/` goes in it |
| Polish fuzz (long) | `npx tsx scripts/fuzz-polish.ts --iterations 60000 --seed 1 --depth 6 --edits 3` | `60000 pairs, seed 1, depth 6, edits 3, ~9 s: 0 miss(es)`, exit 0. A miss prints the shrunk pair: a change commonmark.js renders that the polish guard didn't report |
| ACL fuzz (long) | `npx tsx scripts/fuzz-acl.ts --iterations 4000 --seed 1 --seeds 30 --show 0` | `paths: 120000 texts, seeds 1–30, ~30 s: 35894 reach a hidden page, 0 leak(s) after redaction; 152 of 55646 reaching only visible pages redacted`, then `routes: 120000 texts, … ~45 s: 37812 reach a hidden page, 0 leak(s) after redaction; 118 of 51402 reaching only visible pages redacted` (on a docs site), exit 0. A leak prints the text and how it still reaches the page; past 0.5% over-redaction a line says so, and either exits 1 |
| Placeholder fuzz (long) | `npx tsx packages/ui/scripts/fuzz-placeholder.ts --iterations 50000 --seed 1` | `50000 pages, seed 1, ~6 s: 0 link(s) show the placeholder; 25853 render a box`, exit 0. A finding prints the page: a link the web app renders whose text is or holds `[restricted page]`. Its positive control (outer-first in `parseGfm`) finds 103 |
| Admonition fuzz (long) | `npx tsx packages/ui/scripts/fuzz-admonitions.ts --docusaurus <site dir> --iterations 3000 --seed 1` | `3000 pages, seed 1, Docusaurus 3.9.2, ~5 s: 3000 compared (0 refused); 3507 boxes, 0 mismatch(es); 4827 of Docusaurus's left as text`, exit 0. `<site dir>` is a Docusaurus 3 site after `npm install` (it loads that site's packages: a checkout you trust). A mismatch prints the page: a box the page view makes that Docusaurus doesn't, or whose type, title or content differs. Its positive control (closers matched innermost first) finds 273 |
| Heading-id fuzz (long) | `npx tsx packages/ui/scripts/fuzz-heading-ids.ts --docusaurus <site dir> --iterations 3000 --seed 1` | `3000 pages, seed 1, Docusaurus 3.9.2, ~2 s: 2576 compared (424 refused); 8348 h2–h6, 0 mismatch(es)`, exit 0. `<site dir>` as for the admonition fuzz. A mismatch prints the page: an h2–h6 whose id isn't Docusaurus's, or has none where Docusaurus's could be given. Its positive control (an h1's slug not counted) finds 7 |
| Adopt link fuzz (long) | `npx tsx scripts/fuzz-adopt-links.ts --iterations 2000 --seed 1` | `2000 pages, seed 1, ~22 s: 3403 links rewritten, 897 left; 0 miss(es)`, exit 0. A miss prints the page before and after `adopt`: a rewritten link that names another page, drops its fragment, or breaks the page's other links. Its positive control (backticks unescaped, no whole-parse check) finds 19 |
| Clean install | `npm run build && npm pack && npx tsx scripts/smoke-install.ts ./<one>.tgz` | eight `PASS` lines (bin, nothing of pro, init lints clean, nine tools, the polish prompt, a citable hit, `serve` serving the web app, `/mcp` answering the token only), then `clean install: all checks passed`, exit 0. CI runs it on every PR |
| Release guard | `npx tsx scripts/release-guard.ts v<version>` | `v<version> can be released as …`, exit 0; otherwise a `REFUSED` line for each disagreement (tag, versions, name, the MCP listing, notes), exit 1. The release workflow runs it before anything else |
| Local server | `npm run build && node dist/cli.js serve examples/acme` | `docsworth: serving …/examples/acme (local) at http://127.0.0.1:4747/#t=<token>` on stderr; open that URL for the web app (it is served from `dist/web`, so build first); Ctrl-C stops it. Run in a terminal on macOS, it then prints `docsworth: opening it in your browser (--no-open skips this)` and opens the app connected, through a single-use code, then `docsworth: the link it opened was claimed`. Piped (tests, scripts, the preview tool), nothing opens. The token lives in `$XDG_STATE_HOME/docsworth/<repo>-<hash>/serve-token`; `--print-token` shows it |
| Lint the example | `npm run docsworth -- --as-of 2026-11-02 lint examples/acme` | `24 pages, 0 errors, 3 warnings`, exit 0 |
| Search latency | `npm run bench:search` | `5000 pages … p95 ~4 ms … → PASS`, exit 0 |
| Plugin manifests | `claude plugin validate plugin && claude plugin validate .` | `✔ Validation passed` twice, with no warnings (Claude Code 2.1.336); the plugin's run adds that the plugin directory's checks `found nothing to report`. A `bin` warning means a file is in `plugin/bin/` again: claude.ai and Cowork refuse a plugin with one, so the launcher lives in `plugin/scripts/` |
| Live checks | `npm run live:github` · `live:serve` · `live:quickstart` · `live:skills` · `live:governance` · `live:polish` | Read `.env` (see `.env.example`); each prints PASS lines or `SKIPPED: <missing var>`. `live:github`, `live:serve`, `live:skills` and `live:polish` open PRs on the scratch repo `DOCSWORTH_LIVE_GITHUB_REPO` names (`live:serve` needs the one `live:github` seeds, and closes its own); close them, don't merge. `live:polish` costs about $2 |
| Build | `npm run build` | Vite's summary for the web app (about 285 KB of JS, plus two chunks the first Edit loads: the edit screen, about 19 KB, and CodeMirror, about 322 KB), then `third-party-notices: dist/THIRD-PARTY-NOTICES.txt, 23 packages`, otherwise silent; emits `dist/` (with the app in `dist/web`, and beside it the license of each package it bundles, in `THIRD-PARTY-NOTICES.txt`) and the host facade's declarations |
| Extension | `npm run build -w @docsworth/extension` | Vite's summary three times: the side panel, options page and worker, then `dist/gmail.js` (about 2 KB) and `dist/capture.js` (about 53 KB, what a Save injects into the tab), each a classic script; then `third-party-notices: dist/THIRD-PARTY-NOTICES.txt, 9 packages`, the licenses of what the three bundle. Load `packages/extension/dist` unpacked in `chrome://extensions`, and run `serve` with `--allow-extension <id>` |

Verification is part of done. A change is finished when `npm test` passes and you have
seen it pass.

## Conventions

- **Commits by an agent for the maintainer:** the maintainer's GitHub noreply address, never
  another account's email: GitHub credits a commit to whichever account holds its email.
- **Language:** TypeScript strict on Node ≥ 22.12, ESM, `module: NodeNext`. Relative
  imports carry `.js`.
- **Dependencies:** use npm (`npm install <pkg>`). Prefer a small `fetch` wrapper over a
  vendor SDK.
- **Time:** every function that compares dates takes `now: Date`. Tests pin `now` to
  `2026-11-02`, so the example repo doesn't rot.
- **Errors:** MCP tools return structured errors. Hidden and unknown page ids must
  produce the *same* not-found error.
- **Output:** stdout belongs to the MCP protocol when running `docsworth mcp`. Logs go to
  stderr.

## Architecture

- `src/core/`: the Apache-2.0 core.
  - schema, frontmatter, CODEOWNERS, SLA, repo loader, lint
  - BM25 search, gate, ACL, identity
  - GitHub client and the PR-only writes
  - the MCP server, and `serve/` (the same server over Streamable HTTP for the web app)
- `packages/ui/` and `packages/web/` (Apache-2.0, private, never published): the shared Preact
  components and MCP client, and the web app. Vite builds the app; `scripts/copy-web.mjs`
  copies it to `dist/web` by path, so core never imports `packages/`. Page markdown renders
  through commonmark.js in safe mode after the tree is rewritten (`packages/ui/src/markdown.ts`),
  from core's GFM parse (`src/core/gfm.ts`, which search's text snippets read too): never
  trust page text in the UI. Docusaurus's admonitions become boxes by moving blocks already parsed (text is parsed
  again only to check it), and only where each fence is proved against the source
  (`packages/ui/src/admonitions.ts`). Headings get Docusaurus's ids (`packages/ui/src/headings.ts`),
  only in github-slugger's alphabet and prefixed `dw-h-`; a link to a heading scrolls there
  through a target bound to its page, and every hash the app writes comes from `hashFor`, so
  none is `#t=`. Core and the packages parse markdown only with
  `src/core/commonmark.ts`'s `Parser`: commonmark.js's, its link destinations read in linear
  time (its own is quadratic on `[a](` repeated). A test refuses an import of commonmark.js's.
- `packages/extension/` (Apache-2.0, private, never published): the Chromium MV3 extension. The
  side panel and options page are extension pages that call `serve` with the shared client;
  the worker only opens the panel and leaves it a capture (keyed, per window, in
  `storage.session`); the Gmail content script may send one message, refused unless it's
  exactly a Gmail thread's context from Gmail's top frame (`src/contract.ts`). The token never
  goes to `storage.local`, which content scripts can read.
- **The logo** is `packages/ui/src/logo.svg`, and `logo-small.svg` for 32 px and less. Everything shows those two: the web app and the extension
  by CSS (`.dw-brand`, `.dw-logo`) and as the tab's icon, and each PNG (the extension's, a phone's, the Mac app's) is filled from them by
  `packages/ui/scripts/draw-icon.mjs`, which stops at anything but a square and plain filled paths. After a change to either,
  `node packages/extension/scripts/icons.mjs --repo .` draws the plugin's icon and the README's again; `icons.test.ts` fails until then.
- **Docsworth pro** (`@docsworth-pro/pro`: mirror connectors, digest, reports, the SIEM
  audit sink, the benchmark) is a separate, proprietary package, not in this repo. The CLI
  finds it by package name at run time (`src/cli.ts`), offers it only `src/core/host.ts`,
  a listed facade, and refuses one built for another `HOST_API`. Raise `HOST_API` on any
  change to that contract. Core never imports pro (`test/layering.test.ts`), and
  `test/package.test.ts` checks the loader against stand-in pros.
- **Tools are declared once,** in `src/core/tool-registry.ts`: surface, write, the policy name
  each answers to, audit fields and returned ids. Policy, server and audit read it.
- **`docsworth serve`:** one KnowledgeService per MCP session, so taint is per tab; the
  `ui_*` tools exist only on HTTP sessions. Host, Origin and the bearer token are checked
  on every request. A cleanup hook goes on the audited transport, not the HTTP one: the
  audit wrapper takes over the inner `onclose`.
- **Every read path goes through `visiblePages(identity)`.** The ACL is applied before
  search, list, stale, read and writes, never after. `check_pr` also checks a PR head's page,
  which isn't in the repo, with `canSee` on the exact blob (`docs/security-model.md`).
- **Writes:** resolve the id → owner check → GET the file at default → create the ref
  `docsworth/<verb>/…` → PUT with an explicit branch → open the PR.
- **Audit:** recorded at the JSON-RPC boundary (`src/core/mcp/audit-transport.ts`), not in
  tool handlers. Write tools log their intent before they run. Events take page ids only
  from the final, ACL-filtered response.
- `docs/format-spec.md` is the public contract.

## Do not touch

- `examples/acme/` dates and the coverage hand count in `test/coverage.test.ts`. They
  move together. Changing one without the other makes the 2% check meaningless.
- Test files, while fixing the bug they catch. Fix the code.

## Recurring mistakes

- A timing test with an absolute bound passes locally and fails on a loaded CI runner, which
  can be 4–8× slower: the 1 MB reference test's 20 s timeout and the 256 KB tests' 1.5 s. →
  Hold time against prose of the same size, measured in the same test (the input-size tests'
  `or within 10× of prose`), give long work its own timeout, and compare a new timing test's
  CI times with its bound before relying on it.
- A refusal test that only asserts "it throws" can pass through a different, later
  refusal. That happened with hidden-id errors that compared messages but not codes.
  → Assert the specific message *and* code, and prove the test by deleting the guard it
  names.
- `live:quickstart` and `live:skills` run a real `claude -p`, which loads the operator's
  own `~/.claude` configuration and global `CLAUDE.md`. A run that wanders into the
  operator's workflow (for example a review gate) is environmental. Read the denial list
  in the output before blaming the skill.
- A check that reads a tool's output passed on nothing, twice, in the packed tests. npm
  writes its HTTP log to stderr, not stdout. And npm 11 logs reading a local tarball, but
  npm 10.9 (CI's, with Node 22.12) doesn't. → Give such a check a positive control that
  every version and cache state produces, and run the packed tests under CI's npm before
  pushing: `npm i -g --prefix <dir> npm@10.9.0`, then put `<dir>/bin` first on `PATH`.
- Deleting a check as unreachable or redundant caused a defect, twice in one change (the
  page view's admonitions, 2026-11-29). A check for U+2028 on a fence line was dropped
  because the grammar refuses such a line anyway, but it was also what kept a regex off a
  quadratic path: 0.2 s for a 16 KB line, 2.3 s for 64 KB. A "not the paragraph's only line"
  check was dropped because a lazy line always follows another, but core's reparse of a
  table's tail makes a lazy line a paragraph of its own, and `renderMarkdown` threw. The
  merge gate found both; no test in the suite did, though a fuzz that only asserts nothing
  throws, written afterwards, finds the second. → Before deleting a check, ask what deleting
  it costs (the work it spares the code after it) and what else produces the input it
  guards, not only what it decides. Write the input that reaches it, fuzz for it, and time
  the path behind it at a large input; keep the check, with a test of that input, when
  that's cheaper than proving it unneeded.
- An invisible character written as itself where its escape was meant, five times (2026-11-30 to
  12-01): a U+2028 and a U+2029 in two tests, a no-break space in a probe, then three times in the
  comment of the test written to catch them, which found each. A diff shows one as nothing or as a
  space, and an editor may strip it, so a test quietly tests something else. →
  `test/invisible-characters.test.ts` refuses, in any tracked file, a character that shows as
  nothing or as a space (but the space, tab and a line's end; an emoji's variation selector and
  joiner too), naming its file, line and code point. It passes over only a binary file (a NUL in
  its first 8000 bytes, as `git diff` reads it) that isn't UTF-8. Write such a character as an
  escape (in markdown prose, `&#xA0;`), or in a test build it from its code point. To fix one,
  rewrite it from its code point (`perl -CSD -pi -e 's/\x{a0}/\\u00a0/g' <file>` in code; above
  U+FFFF, `\u{e0100}` in a string or a `u` regex, a surrogate pair in JSON): retyping the escape
  can slip the same way.

## Review

The review policy for this repo is in [REVIEW.md](./REVIEW.md).
