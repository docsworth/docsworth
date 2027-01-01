import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createDocument } from "@mixmark-io/domino";
import { HtmlRenderer, Parser } from "commonmark";
import { afterAll, describe, expect, it } from "vitest";
import { canSee, type Identity, RESTRICTED, redactionSweep, redactLinks, untilStable } from "../src/core/acl.js";
import { ConfigSchema } from "../src/core/config.js";
import { parseGfm } from "../src/core/gfm.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { pageLinks } from "../src/core/links.js";
import { ASCII_REFERENCES, cutKeepingReading, gfmTableLines, INVISIBLE_REFERENCES, linesWhere, namingLines, pageNames, tableRows, withinBlocks } from "../src/core/references.js";
import { extractLinks, type InvalidPage, isPage, loadRepo, parsePage } from "../src/core/repo.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { body, labelsLeft, leaks, rng, titlesLeft } from "./acl-oracle.js";
import { FUZZ_IDENTITIES, fuzzRepo, routeRepo } from "./acl-fuzz-fixture.js";
import { gitAt } from "./git-fixture.js";
import { ACME, acmeOnGitHub, bestInTurns, copyAcme, DEFAULT_CONFIG, INDEX, makeRepo, NOW, numbered, page } from "./helpers.js";
import { mirrorPage, serveMirror, writeMirror } from "./mirror-helpers.js";

// Link redaction, case by case: each way of writing a reference to a page the caller
// can't see, as CommonMark, GFM, HTML and URLs allow. The oracle (acl-oracle.ts) checks
// each case reaches the hidden page before redaction, so none passes for want of a link.

const fixture = fuzzRepo();
afterAll(fixture.cleanup);
const { repo } = fixture;
const FROM = "knowledge/runbooks/deploy-legacy.md"; // internal
const R = "../security/rotate-db-credentials.md"; // acl: security
const URL = "https://github.com/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md";

const HIDDEN: [string, string][] = [
  ["an inline link", `[x](${R})`],
  ["nested brackets in the link text", `[a [b] c](${R})`],
  ["an escaped bracket in the link text", `[x \\] y](${R})`],
  ["a definition with its destination on the next line", `[x]\n\n[x]:\n${R}`],
  ["a definition in a quote", `> [x]\n>\n> [x]: ${R}`],
  ["a definition in a list item", `- [x]: ${R}\n\n[x]`],
  ["a definition with no space after the colon", `[x]:${R}\n\n[x]`],
  ["an unquoted href", `<a href=${R}>x</a>`],
  ["an img src", `<img src="${R}">`],
  ["a tag across lines", `<a\n  href="${R}">x</a>`],
  ["an attribute value across lines", `<a href="../security/rotate-db-\ncredentials.md">x</a>`],
  ["a percent escape across lines", `- <a href="../security/rotate-db-credentials%2\n  Emd">x</a>`],
  ["a numeric character reference", `[x](../security/rotate-db-credentials&#46;md)`],
  ["named character references", `[x](..&sol;security&sol;rotate-db-credentials&period;md)`],
  ["a numeric reference without its `;`, in HTML", `<a href="../security/rotate-db-credentials&#46md">x</a>`],
  // Review, round 5: a `\` from a reference is a `/` to a browser, as a written one is.
  ["a backslash as a named reference, in an img", '<img src="..&bsol;security&bsol;rotate-db-credentials.md">'],
  ["a backslash as a numeric reference, in an img", '<img src="..&#92;security&#92;rotate-db-credentials.md">'],
  ["percent-encoding, %2F included", `[x](..%2Fsecurity%2Frotate-db-credentials%2Emd)`],
  ["backslash escapes", `[x](..\\/security\\/rotate-db-credentials\\.md)`],
  ["Windows separators in HTML", `<a href="..\\security\\rotate-db-credentials.md">x</a>`],
  // `\.` is an escaped `.` to CommonMark but a `/` and a `.` to a browser in raw HTML.
  ["Windows separators after a dot, in HTML", '<img src=".\\..\\team-secret.md">'],
  ["a GitHub URL", `[x](${URL})`],
  ["an autolink", `<${URL}>`],
  ["a bare URL", `see ${URL}#L3 now`],
  ["a protocol-relative URL", `[x](${URL.slice("https:".length)})`],
  ["the repo path in text", "run `cat knowledge/security/rotate-db-credentials.md` first"],
  ["the path under the root in text", "see security/rotate-db-credentials.md for it"],
  ["a detour through another directory", `[x](zz/../${R})`],
  ["a root-relative link", "[x](/knowledge/security/rotate-db-credentials.md)"],
  ["a query and a fragment", `[x](${R}?plain=1#L2)`],
  ["a link in a table", `| a | [x](${R}) |\n| - | - |`],
  // Review, round 4: markup inside a path renders away (`**x.md**` shows `x.md`).
  ["the file name in bold", "see knowledge/security/**rotate-db-credentials.md** first"],
  ["emphasis inside the file name", "see knowledge/security/rotate-db-**credentials.md** first"],
  ["the file name as code", "see knowledge/security/`rotate-db-credentials.md` first"],
  ["code that starts with a space, inside a name with spaces", "see knowledge/security/on` call (old).md` first"],
  ["markup after an underscore that stays", "see knowledge/security/break_**glass.md** first"],
  // Review, round 8: a comment shows nothing.
  ["a comment inside the path", "See knowledge/security/<!--gap-->rotate-db-credentials.md"],
  // Merge gate, PR 13: a comment past a length bound was kept, and its spaces split the path.
  ["a long comment with spaces inside the path", `See knowledge/security/<!--${"a ".repeat(600)}-->rotate-db-credentials.md`],
  ["a tag with `<` in a quoted value inside the path", 'See knowledge/security/<span title="a<b">rotate-db-credentials.md'],
  // Each shows the path in a browser (commonmark.js, then an HTML5 parser): read left to
  // right, as CommonMark reads them, and ended where a browser ends them.
  ["`<!-->`, a whole comment, inside the path", "See knowledge/security/<!-->rotate-db-credentials.md<!-- x -->"],
  ["a comment opener in a tag's quoted value, inside the path", 'See knowledge/security/<span title="<!--">rotate-db-credentials.md<span title="-->">'],
  ["a CDATA opener inside a comment, inside the path", "See knowledge/security/<!-- <![CDATA[ -->rotate-db-credentials.md ]]>"],
  ["a comment a browser ends at `--!>`", "See knowledge/security/<!-- a --!>rotate-db-credentials.md -->"],
  ["a processing instruction a browser ends at its first `>`", "See knowledge/security/<?>rotate-db-credentials.md?>"],
  ["CDATA a browser ends at its first `>`", "See knowledge/security/<![CDATA[>rotate-db-credentials.md]]>"],
  // A comment with no end is text, so markup after it still renders away.
  ["an unclosed comment, then markup inside the path", "See <!-- x knowledge/security/<b></b>rotate-db-credentials.md"],
  // And where raw HTML is dropped whole, as CommonMark spans it.
  ["a comment holding `--!>`, dropped whole", "See knowledge/security/<!-- a --!> b -->rotate-db-credentials.md"],
  ["a tag inside the file name", "see knowledge/security/rotate<b>-db</b>-credentials.md first"],
  ["the file name in emphasis, by underscores", "see knowledge/security/_rotate-db-credentials.md_ first"],
  ["a link inside the path", "see [knowledge/security/rotate-db-](x)credentials.md first"],
  ["a reference link inside the path", "see [knowledge/security/rotate-db-][r]credentials.md first\n\n[r]: x"],
  ["an image inside the path", 'see knowledge/security/rotate-db-![](x "t")credentials.md first'],
  ["markup between two non-ASCII letters", "see knowledge/security/日**本.md** first"],
  ["the same through the full reader (an `&` selects it)", "see knowledge/security/日**本.md** &amp; more"],
  // An entity broken across lines ends at the break, as HTML reads it: `zz\u00047;..`
  // is a segment the next `..` cancels, so this reaches the hidden root-level page.
  ["an entity broken across lines", '<img src="zz&#4\n7;../../../team-secret.md">'],
  // Review, round 7: `(draft)` is a directory's own name, which a later `..` leaves.
  ["a directory named in parentheses, after ./", '<iframe src="./(draft)/../../team-secret.md"></iframe>'],
  ["a directory named in parentheses", '<iframe src="(draft)/../../team-secret.md"></iframe>'],
  ["indented code", "    cat knowledge/security/rotate-db-credentials.md"],
  ["a name with spaces and parentheses", "[x](<../security/on call (old).md>)"],
  ["the same, percent-encoded", "[x](../security/on%20call%20(old).md)"],
  ["a non-ASCII name", "[x](../services/ledger/café.md)"],
  ["a non-ASCII name as a named reference", "[x](../services/ledger/caf&eacute;.md)"],
  ["a non-ASCII name percent-encoded", "[x](../services/ledger/caf%C3%A9.md)"],
  // Review, round 1: an astral letter is two code units; `&Afr;` (U+1D504) undecoded is one.
  ["an astral name as a named reference, in an img", '<img src="../security/&Afr;.md">'],

  ["a root-level team page", "[x](../team-secret.md)"],
  ["a page that didn't load", "[a [b] c](../security/broken.md)"],
  // Merge gate, PR 13: a link to a path under the root that is no page fails closed as
  // the precise pass does, but the sweep only knew pages that exist. Now every place a
  // destination stands is read.
  ["a link with brackets in its text, to no page", "[a [b] c](../security/not-loaded.md)"],
  ["an img src to no page", '<img src="../gone/away.md">'],
  ["a definition in a quote, to no page", "> [x]\n>\n> [x]: ../gone/away.md"],
  ["a destination on the next line, to no page", "[a [b] c](\n../gone/away.md)"],
  ["an href broken across lines, to no page", '- <a href="../gone/aw\n  ay.md">x</a>'],
  ["a percent escape broken across lines, to no page", '<a href="../gone/away%2\nEmd">x</a>'],
  // A lone tag starts a raw HTML block: its later lines are HTML as written, quote marker
  // and all, so this href is `../index> .md`, no page (in a paragraph, `../index.md`).
  ["an href in a raw HTML block, its quote marker in the value", '<img src="x.png" alt="x">\n> <a href="../index\n> .md">t</a>'],
  // In a raw HTML block a browser takes a tag CommonMark's grammar wouldn't (a stray `"x"`).
  ["a tag only a browser takes, in a raw HTML block, to no page", '<div><img src="../gone/away.md" "x"></div>'],
  // A quote a paragraph leaves open: a browser's reading would run on into the next tag,
  // but the paragraph ends, and CommonMark reads that tag in a block of its own.
  ["a tag after a quote a paragraph leaves open, to no page", 'see <b title="x\n\n<img src="../gone/away.md">'],
  // Merge gate, PR 13, round 4: a GitHub URL into the repo (github.repo) to a path under the
  // root that is no page fails closed too, on any branch and however it's written.
  ["a GitHub URL into the repo, to no page", "[x](https://github.com/acme/knowledge/blob/main/knowledge/gone/away.md)"],
  ["the same, encoded, past a % that starts no escape", "[x](https://github.com/acme/knowledge/blob/100%/knowledg%65/security/not-loaded.md)"],
  ["a GitHub URL on another branch, to a page that isn't on this one", "[x](https://github.com/acme/knowledge/blob/feature/new/knowledge/security/not-loaded.md)"],
  ["a raw URL into the repo, to no page", '<img src="https://raw.githubusercontent.com/acme/knowledge/main/knowledge/gone/away.md">'],
  ["a bare URL into the repo, to no page", "see https://github.com/acme/knowledge/blob/main/knowledge/gone/away.md now"],
  ["an autolink into the repo, to no page", "<https://github.com/acme/knowledge/blob/main/knowledge/gone/away.md>"],
  ["a bare URL into the repo with a comment inside, to no page", "see https://github.com/acme/knowledge/blob/main/knowledge/gone/a<!--x-->way.md now"],
  // Merge gate, PR 13, round 6: markup can split the host itself, which still shows whole.
  ["a bare URL into the repo, its host split by markup, to no page", "see https://git**hub.com**/acme/knowledge/blob/main/knowledge/gone/away.md now"],
  // Merge gate, PR 13, round 12: hosts a browser's URL parser maps to github.com.
  ["a bare URL into the repo, its host in fullwidth, to no page", "see https://\uff47ithub.com/acme/knowledge/blob/main/knowledge/gone/away.md now"],
  ["a URL into the repo, an ideographic full stop in its host, to no page", "[x](https://github\u3002com/acme/knowledge/blob/main/knowledge/gone/away.md)"],
  ["a URL into the repo, its host percent-encoded, to no page", '<a href="https://%67ithub.com/acme/knowledge/blob/main/knowledge/gone/away.md">x</a>'],
  ["a URL into the repo, a soft hyphen in its host, to no page", "see https://git\u00adhub.com/acme/knowledge/blob/main/knowledge/gone/away.md now"],
  ["a bare URL into the repo with no scheme, a fullwidth full stop in its host, to no page", "see github\uff0ecom/acme/knowledge/blob/main/knowledge/gone/away.md now"],
  ["an href into the repo broken across lines in its scheme, to no page", '<a href="h\nttps://github.com/acme/knowledge/blob/main/knowledge/gone/away.md">x</a>'],
  // A markdown destination's `\` reaches the href as `%5C` (commonmark.js), which a browser
  // keeps: a path that is no page.
  ["a URL into the repo in a markdown link, with a backslash, to no page", "[x](https://github.com/acme/knowledge/blob/main/knowledge/runbooks\\deploy-production.md)"],
  // A space percent-encoded is part of the URL; only one written ends it.
  ["a bare URL into the repo with an encoded space, to no page", "see https://github.com/acme/knowledge/blob/main/knowledge/team%20space/gone.md now"],
  // In a raw HTML block `\-` is no escape, and a `>` line is HTML too, not a blank one.
  ["a URL into the repo in a raw HTML block, a backslash as written", '<img src="x.png" alt="x">\n> [r][]\n>\n> [r]: https://github.com/acme/knowledge/blob/main/knowledge/runbooks/deploy\\-production.md'],
  ["a URL into the repo broken across lines in an href, to no page", '<a href="https://github.com/acme/know\nledge/blob/main/knowledge/gone/away.md">x</a>'],
  // Merge gate, PR 13, round 5: a URL a browser reads as the repo's, though not as written.
  ["a URL into the repo with its port, to no page", "[x](https://github.com:443/acme/knowledge/blob/feature/new/knowledge/security/not-loaded.md)"],
  ["a bare URL into the repo with its port, to no page", "see https://github.com:443/acme/knowledge/blob/main/knowledge/gone/away.md now"],
  // Broken across lines in an href, where only the destination is read whole:
  ["a URL into the repo with userinfo, to no page", '<a href="https://someone@github.com/acme/know\nledge/blob/main/knowledge/gone/away.md">x</a>'],
  ["a URL into the repo on www, to no page", '<a href="https://www.github.com/acme/know\nledge/blob/main/knowledge/gone/away.md">x</a>'],
  ["a URL into the repo with a trailing dot and capitals, to no page", '<img src="HTTPS://GitHub.com./acme/knowledge/blob/main/knowledge/gone/away.md">'],
  ["a URL into the repo with no slashes after its scheme, to no page", '<a href="https:github.com/acme/know\nledge/blob/main/knowledge/gone/away.md">x</a>'],
  // A space in a directory: the reference starts at the `<` or quote, before the space
  // (with a `./`, so the path isn't spelled out as it is in the repo).
  ["a directory with a space, in angle brackets", "[a [b] c](<../team space/./plans.md>)"],
  ["a directory with a space, in an attribute", '<img src="../team space/./plans.md">'],
  ["a directory with a space, spelled out in text", "see `knowledge/team space/plans.md` or team space/plans.md"],
  // Three spaces: past the two words the sweep reads back, so the start at `<` or the
  // quote reaches it, and in text only the repo path spelled out does.
  ["a directory with three spaces, in angle brackets", "[a [b] c](<../a b c d/./notes.md>)"],
  ["a directory with three spaces, in an attribute", '<img src="../a b c d/./notes.md">'],
  ["a directory with three spaces, spelled out in text", "see knowledge/a b c d/notes.md for it"],
  ["two non-ASCII letters in a row", "[a [b] c](../security/日本.md)"],
  // Past what the sweep reads back, it redacts without resolving.
  ["a destination longer than the sweep reads back", `[a [b] c](${"x/".repeat(300)}${"../".repeat(301)}team-secret.md)`],
  ["forty directories in parentheses, then out of them", `[a [b] c](${"(a)/".repeat(40)}${"../".repeat(41)}team-secret.md)`],
];

describe("link redaction: every form of a link to a hidden page", () => {
  it.each(HIDDEN)("%s", (_name, text) => {
    expect(leaks(text, FROM, repo, LOCAL_IDENTITY), "the case reaches the hidden page").not.toEqual([]);
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(leaks(out, FROM, repo, LOCAL_IDENTITY)).toEqual([]);
    expect(out).toContain(RESTRICTED);
  });

  // GitHub matches paths byte for byte, so the oracle doesn't count these; a file system
  // that ignores case or Unicode composition (macOS, Windows) opens the hidden page. And
  // GitHub's strikethrough, which isn't core CommonMark, renders the path whole.
  it.each([
    ["the file name struck through", "see knowledge/security/~~rotate-db-credentials.md~~ first"],
    // An invisible character shows nothing either; a reader sees the path whole.
    ["a soft hyphen inside the path, as a reference", "see knowledge/security/rotate-db-cred&shy;entials.md first"],
    ["a zero-width space inside the path, as written", "see knowledge/security/rotate-db-cred\u200bentials.md first"],
    ["a zero-width space inside the path, as a numeric reference", "see knowledge/security/rotate-db-cred&#8203;entials.md first"],
    ["a path differing only in case", "[a [b] c](../Security/Rotate-DB-Credentials.MD)"],
    ["the repo path in capitals, in text", "see KNOWLEDGE/SECURITY/ROTATE-DB-CREDENTIALS.MD"],
    ["a decomposed name", "[a [b] c](../services/ledger/cafe\u0301.md)"],
    ["a combining mark, percent-encoded", "[a [b] c](../services/ledger/cafe%CC%81.md)"],
    ["a combining mark as a reference", '<img src="../services/ledger/cafe&#769;.md">'],
    ["a combining mark as a reference, in text", "see knowledge/services/ledger/cafe&#769;.md first"],
  ])("as a file system or GitHub reads it, though CommonMark's oracle doesn't: %s", (_name, text) => {
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });

  it("reads a value broken across lines whose rest looks like a list marker", () => {
    // Merge gate, PR 13: read as raw HTML (URL parsing drops the line break) this reaches
    // `security/1. secret.md`, but the joined view took `1. ` for a list marker and
    // dropped it. CommonMark itself reads a list item here, so the oracle sees no link.
    const out = redactLinks('<a href="../security/\n1. secret.md">x</a>', FROM, repo, LOCAL_IDENTITY);
    expect(out).not.toMatch(/secret/);
    expect(out.split("\n").every((l) => l.includes(RESTRICTED))).toBe(true);
  });

  // Forms the oracle doesn't read: other attributes HTML reads as a URL.
  it.each([
    ["a srcset", '<img srcset="x.png 1x, ../gone/away.md 2x">'],
    // Merge gate, PR 13, round 7: some attributes hold a list of URLs.
    ["a ping, second in its list", '<a href="#" ping="https://example.com/x ../gone/away.md">x</a>'],
    ["an imagesrcset, second in its list", '<link rel="preload" as="image" imagesrcset="x.png 1x, ../gone/away.md 2x">'],
    ["an archive, first in its list", '<object archive="../gone/away.md x.jar"></object>'],
    ["an object's data", '<object data="../gone/away.md"></object>'],
    ["an iframe's srcdoc", `<iframe srcdoc="<a href='../gone/away.md'>x</a>"></iframe>`],
    ["an iframe's srcdoc, its references encoded", '<iframe srcdoc="&lt;a href=&quot;../gone/away.md&quot;&gt;x&lt;/a&gt;"></iframe>'],
    ["a refresh", '<meta http-equiv="refresh" content="0; url=../gone/away.md">'],
    // A `?` percent-encoded is part of the path; only one written starts a query.
    ["a bare URL into the repo with an encoded `?`", "see https://github.com/acme/knowledge/blob/main/knowledge/gone%3F/away.md now"],
  ])("refuses %s to no page", (_name, text) => {
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toContain("away");
  });

  // Merge gate, PR 13, round 9: a srcdoc is a document of its own, read by every sweep.
  it.each([
    ["a hidden page's path split by markup", '<iframe srcdoc="see knowledge/security/rotate-db-<b></b>credentials.md"></iframe>'],
    ["the same, its markup encoded", '<iframe srcdoc="see knowledge/security/rotate-db-&lt;b&gt;&lt;/b&gt;credentials.md"></iframe>'],
  ])("reads an iframe's srcdoc as a document: %s", (_name, text) => {
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });

  // Merge gate, PR 13, round 10: a browser resolves every relative URL against the first
  // `<base href>`, wherever it stands; a srcdoc inherits its parent's.
  // Without the base, `../index.md` is the visible root index; with it, the hidden
  // `knowledge/security/index.md`.
  it.each([
    ["a relative base", '<base href="../security/x/"><a href="../index.md">open</a>'],
    ["a markdown link under a base", '<base href="../security/x/">\n\n[open](../index.md)'],
    ["a base that's a URL into the repo", '<base href="https://github.com/acme/knowledge/blob/main/knowledge/security/x/">\n\n[open](../index.md)'],
    ["a base inherited by a srcdoc", `<base href="../security/x/"><iframe srcdoc="<a href='../index.md'>x</a>"></iframe>`],
  ])("resolves a link against a base: %s", (_name, text) => {
    expect(redactLinks(text.replace(/<base[^>]*>/, ""), FROM, repo, LOCAL_IDENTITY), "without the base, a visible page").toBe(text.replace(/<base[^>]*>/, ""));
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toContain("index.md");
  });

  it("reads a URL's path as written: no compatibility mapping, a named reference to a non-ASCII letter", () => {
    // NFKC maps `𝔄` to `A`; a path isn't normalized so, only a host is (by the URL parser).
    const sam = FUZZ_IDENTITIES.find((w) => w.teams.has("security"))!;
    for (const text of ["[x](https://github.com/acme/knowledge/blob/main/knowledge/security/\u{1d504}.md)", "see https://github.com/acme/knowledge/blob/main/knowledge/security/\u{1d504}.md now", "[x](https://github.com/acme/knowledge/blob/main/knowledge/security/&Afr;.md)"]) {
      expect(redactLinks(text, FROM, repo, sam)).toBe(text);
    }
  });

  it("fails closed on a srcdoc nested deeper than any page nests one", () => {
    const nest = (doc: string) => `<iframe srcdoc="${doc.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}"></iframe>`;
    const deep = nest(nest(nest(nest("nothing to hide here"))));
    expect(redactLinks(nest(nest(nest("nothing to hide here"))), FROM, repo, LOCAL_IDENTITY)).toBe(nest(nest(nest("nothing to hide here"))));
    expect(redactLinks(deep, FROM, repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });

  it("refuses a link to no page even where nothing is hidden, as the precise pass does", () => {
    const acme = loadRepo(ACME);
    const all: Identity = { mode: "github", login: "ada", teams: new Set(["payments", "security", "platform"]), repoAccess: true, canWrite: true };
    expect(acme.pages.every((p) => canSee(p, all)) && acme.invalid.length === 0, "nothing in the example is hidden from this caller").toBe(true);
    const from = "knowledge/runbooks/deploy-production.md";
    expect(redactLinks("[x](../security/not-loaded.md)", from, acme, all)).toBe(RESTRICTED);
    expect(redactLinks("[a [b] c](../security/not-loaded.md)", from, acme, all)).toBe(RESTRICTED);
    expect(redactLinks("[a [b] c](../index.md)", from, acme, all)).toBe("[a [b] c](../index.md)");
    // The example runs locally (no github.repo): no URL can be told to be into the repo.
    const url = "[x](https://github.com/acme/knowledge/blob/main/knowledge/gone/away.md)";
    expect(redactLinks(url, from, acme, all)).toBe(url);
  });

  // Merge gate, PR 13, round 6: a port in api_url was kept on one side and read past on the other.
  it.each(["https://ghe.example.com/api/v3", "https://ghe.example.com:8443/api/v3"])("refuses a URL into the repo on GitHub Enterprise Server, by its host (%s)", (api) => {
    const ghe = makeRepo(
      { ...INDEX, "knowledge/runbooks/a.md": page({ id: "a", title: "A" }) },
      { config: `${DEFAULT_CONFIG.replace("org: acme\n", `org: acme\n  repo: acme/knowledge\n  api_url: ${api}\n`)}` },
    );
    try {
      expect(ghe.config.github.api_url).toBe(api);
      const from = "knowledge/runbooks/a.md";
      const who: Identity = { mode: "github", login: "ada", teams: new Set(), repoAccess: true, canWrite: true };
      const web = api.replace("/api/v3", "");
      for (const text of [`see ${web}/acme/knowledge/blob/main/knowledge/gone/away.md`, `see ${web}/raw/acme/knowledge/main/knowledge/gone/away.md`, "[x](https://ghe.example.com/acme/knowledge/blob/main/knowledge/gone/away.md)"]) {
        expect(redactLinks(text, from, ghe, who)).toBe(RESTRICTED);
      }
      // github.com is another host there, so another repo.
      const elsewhere = "see https://github.com/acme/knowledge/blob/main/knowledge/gone/away.md";
      expect(redactLinks(elsewhere, from, ghe, who)).toBe(elsewhere);
      expect(redactLinks("see https://ghe.example.com/acme/knowledge/blob/main/knowledge/runbooks/a.md", from, ghe, who)).toBe("see https://ghe.example.com/acme/knowledge/blob/main/knowledge/runbooks/a.md");
    } finally {
      ghe.cleanup();
    }
  });

  it("is kept for a caller who can see the page", () => {
    const sam = FUZZ_IDENTITIES.find((w) => w.teams.has("security"))!;
    for (const [, text] of HIDDEN.slice(0, 30)) expect(redactLinks(text, FROM, repo, sam)).toBe(text);
  });
});

const VISIBLE: [string, string, string][] = [
  ["a relative link", FROM, "[x](deploy-production.md)"],
  // knowledge/index.md is visible while knowledge/security/index.md isn't: same file name.
  ["a link to a page that shares a hidden page's file name", FROM, "[x](../index.md)"],
  ["the same from the hidden page's directory", "knowledge/security/rotate-db-credentials.md", '[x](../index.md "t") and <a href="./../index.md">y</a>'],
  ["a detour that cancels the directory", "knowledge/security/rotate-db-credentials.md", "[x](%2e/../index.md)"],
  ["a GitHub URL to a visible page", FROM, "[x](https://github.com/acme/knowledge/blob/main/knowledge/index.md)"],
  ["a path in text", FROM, "see ../index.md and knowledge/index.md, then [the index](../index.md)"],
  ["a definition in a quote", FROM, "> [ref]\n>\n> [ref]: ../onboarding/on-call.md"],
  // A raw HTML block ends at a blank line; in the list item after it, a value broken
  // across lines is read past the item's indent, as CommonMark reads a paragraph.
  ["an href broken across lines, after a raw HTML block", FROM, '<img src="x.png" alt="x">\n\n- <a href="../ind\n  ex.md">t</a>'],
  ["a GitHub URL into the repo, on a branch named after the root", FROM, "[x](https://github.com/acme/knowledge/blob/knowledge/update/knowledge/index.md)"],
  ["a URL elsewhere, to a path that would be no page", FROM, "see https://example.com/acme/knowledge/blob/main/knowledge/gone/away.md and [x](https://notgithub.com/acme/knowledge/blob/main/knowledge/gone/away.md)"],
  ["a GitHub URL into another repo", FROM, "see https://github.com/acme/other/blob/main/knowledge/gone/away.md"],
  // In raw HTML a browser reads `\` as `/` itself: the visible page.
  ["a URL into the repo in an href, with a backslash, to a visible page", FROM, '<a href="https://github.com/acme/knowledge/blob/main/knowledge/runbooks\\deploy-production.md">x</a>'],
  ["Windows separators in HTML", FROM, '<a href="..\\index.md">x</a>'],
  // In raw HTML `\.` is `/` then `.`, not CommonMark's escaped `.`: `./../index.md`.
  ["Windows separators after a dot, in HTML", FROM, '<a href=".\\..\\index.md">x</a>'],
  ["character references", FROM, "[x](..&#47;index&period;md)"],
  // Review, round 1: the path continues past the space to a visible page; its tail
  // `security/rotate-db-credentials.md` is a hidden page's path under the root.
  ["a path whose tail is a hidden page's, in angle brackets", FROM, "[x](<../team space/security/rotate-db-credentials.md>)"],
  ["the same, percent-encoded", FROM, "[x](../team%20space/security/rotate-db-credentials.md)"],
  ["the same as a GitHub URL", FROM, "[x](https://github.com/acme/knowledge/blob/main/knowledge/team%20space/security/rotate-db-credentials.md)"],
  // A browser keeps `%5C`, so this names no page; the liberal reading (`\` as `/`) is the
  // visible one, and a `.md` naming no page is the liberal reading's to judge.
  ["the same after an escaped backslash", FROM, "[x](..&bsol;team%20space/security/rotate-db-credentials.md)"],
];

describe("link redaction: a hidden page named in a destination's query", () => {
  // The destination pass reads a destination as the URL it is, its query cut; the name
  // sweep reads a hidden page's path anywhere, a query included, in every form a value
  // takes. (The oracle cuts the query too, so these are asserted directly.)
  it.each([
    ["broken across lines in a quote", '> <a href="./deploy-production.md?next=../security/rotate-db-\n> credentials.md">x</a>', "credentials"],
    ["broken across lines in a raw HTML block, where a list marker is part of it", '<div>\n<a href="./deploy-production.md?next=../security/\n1. secret.md">x</a>\n</div>', "secret"],
    ["with Windows separators after a dot, in HTML", '<a href="./deploy-production.md?next=.\\..\\team-secret.md">x</a>', "team-secret"],
    ["with more spaces than the sweep reads back by words", '<a href="./deploy-production.md?next=../a b c d/./notes.md">x</a>', "notes"],
    ["with a percent escape broken across lines", '<a href="./deploy-production.md?next=../security/rotate-db-credentials%2\nEmd">x</a>', "credentials"],
    ["with two non-ASCII letters broken across lines", '<a href="./deploy-production.md?next=../security/日\n本.md">x</a>', "本"],
  ])("%s", (_name, text, name) => {
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toContain(name);
  });
});

describe("link redaction: the label of a reference whose definition goes", () => {
  // Code review, round 1: as on main, a definition in a quote went and its reference stayed.
  it.each([
    ["a path's as a route's", "> [Rotate the keys]\n>\n> [rotate the keys]: ../security/rotate-db-credentials.md"],
    // A label wrapped across lines is one label to CommonMark.
    ["a label wrapped across lines, in a quote", "> [Rotate\n> the keys]\n>\n> [rotate the keys]: ../security/rotate-db-credentials.md"],
    ["a label wrapped across lines", "[Rotate\nthe keys]\n\n[rotate the keys]: ../security/rotate-db-credentials.md"],
    // Self-review: a reference the forms in place can't read, with a link to the page after
    // its label. With the definition gone, the label read as that link's text, went in place
    // with it, and the reference's text stayed.
    ["a full reference nesting brackets, then a link", `[ref]: ${R} 'Rotate the keys'\n\n[Rotate [nested [more]]][ref](${R})`],
    ["a full reference by a label folded as CommonMark folds it, then a link", `[Straße]: <${R}>\n\n[Rotate the keys][STRASSE](<${R}>)`],
  ])("goes with it: %s", (_name, text) => {
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out).not.toMatch(/Rotate|the keys/i);
  });
});

describe("link redaction: the title of a link that goes", () => {
  // A hidden link's tooltip: left behind its destination, it shows as text. The sweep took
  // only the destination's lines (`> [ref]: …`, then `>   'Rotation policy'` stayed), and
  // the first pass left a title it can't read in place to show the same way.
  // Every title commonmark.js reads: its links' and images', and its definitions'.
  const titles = (text: string) => {
    const parser = new Parser();
    const out: string[] = [];
    const walker = parser.parse(text).walker();
    for (let e = walker.next(); e; e = walker.next()) if (e.entering && (e.node.type === "link" || e.node.type === "image")) out.push(e.node.title ?? "");
    return [...out, ...Object.values((parser as unknown as { refmap: Record<string, { title: string }> }).refmap).map((d) => d.title)];
  };
  it.each([
    ["a definition's, in a quote, on the next line", `> [ref]: ${R}\n>   'Rotation policy'\n\n[x][ref]`],
    ["a definition's, in a list item, on the next line", `- [ref]: ${R}\n  "Rotation policy"\n\n[x][ref]`],
    ["a definition's, in parentheses, the destination on the line after the label", `> [ref]:\n> ${R}\n> (Rotation policy)\n\n[x][ref]`],
    // Code review: a CRLF after `]:` wasn't read as a line ending.
    ["a definition's, in a list item, the destination on the line after the label, past a CRLF", `- [ref]:\r\n  ${R}\r\n  "Rotation policy"\r\n\r\n[x][ref]`],
    ["a definition's, wrapped, from the destination's line", `> [ref]: ${R} 'Rotation\n> policy'\n\n[x][ref]`],
    ["a definition's, wrapped, from the next line", `> [ref]: ${R}\n> 'Rotation\n> policy'\n\n[x][ref]`],
    ["a definition's, on a lazy continuation line", `> [ref]: ${R}\n'Rotation policy'\n\n[x][ref]`],
    ["a definition's, holding an escaped quote", `> [ref]: ${R}\n> 'Rotation \\' policy'\n\n[x][ref]`],
    ["a definition's, holding `]:`", `> [ref]: ${R}\n> 'Rotation ]: policy'\n\n[x][ref]`],
    // At the top level, titles the first pass can't read in place.
    ["a definition's at the top level, holding an escaped quote", `[ref]: ${R}\n"Rotation \\" policy"\n\n[x][ref]`],
    ["a definition's at the top level, holding an escaped parenthesis", `[ref]: ${R}\n(Rotation \\) policy)\n\n[x][ref]`],
    ["a definition's at the top level, longer than the first pass reads", `[ref]: ${R}\n'Rotation ${"policy ".repeat(200)}'\n\n[x][ref]`],
    // Code review: the first pass read a title to its escaped quote, and left the rest.
    ["a definition's at the top level, wrapped after an escaped quote", `[ref]: ${R}\n"Rotation \\"\npolicy"\n\n[x][ref]`],
    ["a definition's at the top level, wrapped after an escaped quote, from the destination's line", `[ref]: ${R} "Rotation \\"\npolicy"\n\n[x][ref]`],
    ["a definition's at the top level, wrapped after an escaped parenthesis", `[ref]: ${R}\n(Rotation \\)\npolicy)\n\n[x][ref]`],
    ["an inline link's, in a quote, on the next line", `> [x](${R}\n> "Rotation policy")`],
    ["an inline link's, its text holding brackets, on the next line", `[a [b] c](${R}\n'Rotation policy')`],
    ["an inline link's, wrapped, holding an escaped quote, in a quote", `> [x](${R} "Rotation \\" more\n> policy")`],
    ["an inline link's, in parentheses", `> [x](${R}\n> (Rotation policy))`],
    ["an inline link's at the top level, holding an escaped quote", `[x](${R}\n"Rotation \\" policy")`],
    ["an image's, in a quote, on the next line", `> ![x](${R}\n> "Rotation policy")`],
  ])("goes with it: %s", (_name, text) => {
    expect(titles(text).some((t) => t.startsWith("Rotation")), "CommonMark reads a title").toBe(true);
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toMatch(/Rotation|policy/);
  });

  // Not a title, as CommonMark reads it: the line is the paragraph's own text, shown with
  // the link or without it, and stays.
  it.each([
    ["after a definition, with more after it", `> [ref]: ${R}\n> 'Rotation policy' and more\n\n[x][ref]`],
    ["after a definition and a blank line", `> [ref]: ${R}\n>\n> 'Rotation policy'\n\n[x][ref]`],
    ["after a definition, in parentheses holding one", `> [ref]: ${R}\n> (Rotation (policy)\n\n[x][ref]`],
    ["after a definition, not closed before a blank line", `> [ref]: ${R}\n> 'Rotation policy\n>\n> more'\n\n[x][ref]`],
    ["after an inline link's `)`", `> [x](${R})\n> "Rotation policy"\n\nend`],
    ["after an inline link's destination and a blank line", `> [x](${R}\n>\n> "Rotation policy")\n\nend`],
  ])("keeps a line that is no title: %s", (_name, text) => {
    expect(titles(text).every((t) => t === ""), "CommonMark reads no title").toBe(true);
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out.split("\n")[0]).toBe(`> ${RESTRICTED}`);
    expect(out.split("\n").slice(1, -1)).toEqual(text.split("\n").slice(1, -1));
  });

  // Found by the oracle reading titles: a definition's line taken with its label, another
  // definition of it gone in the first pass, not as a destination the sweep refuses.
  const payments = FUZZ_IDENTITIES.find((w) => [...w.teams].join(",") === "payments")!;
  const hotfix = "knowledge/runbooks/hotfix-branch.md";
  const withLabel = "> [ref]: &#46&#x2E;/decisions/ADR-0003-idempotency-keys.md\n>   'Rotation policy'\n\n[ref]: https://github.com/acme/knowledge/blob/main/knowledge/runbooks/a%20b%20c%20d/secret.md\n\n[x][ref]";
  it("goes with a definition's line, whatever takes it: with its label", () => {
    const out = redactLinks(withLabel, hotfix, repo, payments);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toMatch(/Rotation|policy/);
    expect(titlesLeft(withLabel, out, hotfix, repo, payments)).toEqual([]);
  });

  it("the oracle sees a hidden link's title left as text", () => {
    const left = `> ${RESTRICTED}\n>   'Rotation policy'\n\n\n\n${RESTRICTED}`;
    expect(titlesLeft(withLabel, left, hotfix, repo, payments)).toEqual([`a hidden link's title shows: "Rotation"`, `a hidden link's title shows: "policy"`]);
    expect(titlesLeft(withLabel, left.replace("'Rotation policy'", RESTRICTED), hotfix, repo, payments)).toEqual([]);
  });
});

describe("link redaction: a link to a visible page stays as written", () => {
  it.each(VISIBLE)("%s", (_name, from, text) => {
    expect(redactLinks(text, from, repo, LOCAL_IDENTITY)).toBe(text);
  });
});

// A page's attachments live in `<stem>.assets/` beside it, so a link into a hidden page's
// `.assets/` names that page as much as a link to it does (the write path's review, 2026-12-11:
// it showed the page's file name). It goes as such a link goes; an invalid page's fails closed.
describe("link redaction: a link into a hidden page's attachments", () => {
  const PNG = "\x89PNG\r\n\x1a\n";
  const assets = makeRepo(
    {
      ...INDEX,
      "knowledge/security/vault.md": page({ id: "sec-vault", owner_team: "security", acl: "security" }),
      "knowledge/security/vault.assets/diagram.png": PNG,
      "knowledge/security/vault.assets/sub/deep.png": PNG,
      "knowledge/security/vault.assets/report.pdf": "%PDF-1.7\n",
      "knowledge/runbooks/deploy.md": page({ id: "rb-deploy" }),
      "knowledge/runbooks/deploy.assets/shot.png": PNG,
      "knowledge/runbooks/loose.assets/orphan.png": PNG,
      "knowledge/runbooks/broken.md": "---\nid: [\n---\n",
      "knowledge/runbooks/broken.assets/x.png": PNG,
    },
    { config: `${DEFAULT_CONFIG}  repo: acme/knowledge\n` },
  );
  afterAll(assets.cleanup);
  const FROM_HERE = "knowledge/runbooks/index.md";
  it.each([
    ["an image", "![d](../security/vault.assets/diagram.png)"],
    ["a link to a PDF", "[report](../security/vault.assets/report.pdf)"],
    ["a file in a directory below", "![d](../security/vault.assets/sub/deep.png)"],
    ["a root-relative link", "![d](/knowledge/security/vault.assets/diagram.png)"],
    ["another case, as a case-insensitive file system opens it", "![d](../security/VAULT.assets/diagram.png)"],
    ["percent-encoded", "![d](../security/vault%2Eassets/diagram.png)"],
    ["a reference definition", "![d][x]\n\n[x]: ../security/vault.assets/diagram.png"],
    ["an HTML image", '<img src="../security/vault.assets/diagram.png">'],
    ["a GitHub URL", "[d](https://github.com/acme/knowledge/blob/main/knowledge/security/vault.assets/diagram.png)"],
    ["a page that didn't load", "![x](broken.assets/x.png)"],
  ])("%s goes", (_name, text) => {
    const out = redactLinks(`Before.\n\n${text}\n`, FROM_HERE, assets, LOCAL_IDENTITY);
    expect(out).toContain(RESTRICTED);
    expect(out.toLowerCase()).not.toMatch(/vault|broken\.assets/);
  });
  it.each([
    ["a visible page's attachment", "![s](deploy.assets/shot.png)"],
    ["an attachments directory with no page", "![o](loose.assets/orphan.png)"],
  ])("%s stays as written", (_name, text) => {
    expect(redactLinks(`${text}\n`, FROM_HERE, assets, LOCAL_IDENTITY)).toBe(`${text}\n`);
  });
  it("stays for someone on the hidden page's team", () => {
    const security: Identity = { mode: "github", login: "s", teams: new Set(["security"]), repoAccess: true, canWrite: false };
    const text = "![d](../security/vault.assets/diagram.png)\n";
    expect(redactLinks(text, FROM_HERE, assets, security)).toBe(text);
  });
});

// The owner's decision (2026-11-13): a route-shaped link that names no page or file fails
// closed, as a `.md` path under the root that is no page does. A route a page's slug or id
// gives it counts as that page: hidden wins a shared route, visible keeps its own.
describe("link redaction: routes, as a docs site serves them", () => {
  const sec = (fm: Record<string, unknown>) => page({ owner_team: "security", acl: "security", ...fm });
  const site = makeRepo({
    ...INDEX,
    "knowledge/guides/intro.md": page({ id: "intro", title: "Intro" }),
    "knowledge/guides/setup.md": page({ id: "setup", title: "Setup" }),
    "knowledge/handbook-page.md": page({ id: "handbook", title: "Handbook" }),
    "knowledge/welcome-page.md": page({ id: "welcome-page", title: "Welcome", slug: "/guides/welcome" }),
    "knowledge/sec/hsm.md": sec({ id: "hsm", title: "HSM" }),
    "knowledge/sec/02-keys.md": sec({ id: "keys", title: "Keys" }),
    "knowledge/old/vault-notes.md": sec({ id: "vault-notes", title: "Vault", slug: "/vault" }),
    "knowledge/old/release.md": sec({ id: "release", title: "Release", slug: "/1.0-release" }),
    // A hidden page a slug moved away from `/setup`, and a visible one a slug moved there.
    "knowledge/setup.md": sec({ id: "setup-legacy", title: "Old setup", slug: "/legacy" }),
    "knowledge/next.md": page({ id: "next", title: "Next", slug: "/start" }),
    // A page that didn't load, its slug kept: hidden.
    "knowledge/broken.md": "---\ntitle: Broken\nslug: /broken-route\n---\nNo valid frontmatter.\n",
    // Review, round 4: a source a slug moves reads a relative link from its URL.
    "knowledge/guides/moved-src.md": page({ id: "moved-src", title: "Moved source", slug: "/moved/intro" }),
    "knowledge/x/secret-page.md": sec({ id: "secret-page", title: "Secret", slug: "/moved/secret" }),
    // Review, round 4: a slug holding punctuation, beside a visible page at the shorter route.
    "knowledge/old/setup-old.md": sec({ id: "setup-old", title: "Old setup", slug: "/guides/setup(old)" }),
    // A dotted file name, its route moved by its id: linked by its stem.
    "knowledge/sec/2.0-plan.md": sec({ id: "plan-2", title: "Plan" }),
    // Under this page's own route: a site with trailing slashes reads `secret` here.
    "knowledge/guides/intro/secret.md": sec({ id: "secret", title: "Intro secret" }),
    // A visible page beside a hidden one at its route read with a trailing slash.
    "knowledge/guides/faq.md": page({ id: "faq", title: "FAQ" }),
    "knowledge/guides/intro/faq.md": sec({ id: "intro-faq", title: "Intro FAQ", slug: "faq" }), // its id would move it
    // Hidden, where `zz%5C../../handbook-page.md` lands from guides/: a browser keeps `%5C`.
    "knowledge/guides/handbook-page.md": sec({ id: "guides-handbook", title: "Guides handbook" }),
    // Two pages at one route: hidden wins.
    "knowledge/shared.md": page({ id: "shared", title: "Shared" }),
    "knowledge/sec/shared-copy.md": sec({ id: "shared-copy", title: "Shared copy", slug: "/shared" }),
    // A page that didn't load, at a visible page's route: hidden wins there too.
    "knowledge/team.md": page({ id: "team", title: "Team" }),
    "knowledge/broken-team.md": "---\ntitle: Broken\nslug: /team\n---\nNo valid frontmatter.\n",
    "vault/README.md": "# The repo's own vault directory\n",
    "src/index.ts": "export {};\n",
    Makefile: "all:\n",
    "knowledge/img/a.png": "png",
  });
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/guides/intro.md";
  const hides = (text: string, at = from) => redactLinks(text, at, site, nina);

  it.each([
    ["a hidden page's route, root-relative", "[HSM](/sec/hsm)"],
    ["the same with the docs prefix", "[HSM](/docs/sec/hsm)"],
    ["the same with a trailing slash", "[HSM](/sec/hsm/)"],
    ["its path relative to this page, without .md", "[HSM](../sec/hsm)"],
    ["a number-prefixed page by its route", "[Keys](/sec/keys)"],
    ["a number-prefixed page by its file name, without .md", "[Keys](../sec/02-keys)"],
    ["a hidden page by its slug, beside a repo directory of the same name", "[Vault](/vault)"],
    ["a hidden page by a dotted slug", "[Release](/1.0-release)"],
    ["a page that didn't load, by its slug", "[Broken](/broken-route)"],
    ["a route naming nothing", "[Gone](/guides/gone)"],
    ["a relative route naming nothing", "[Gone](gone)"],
    ["as an HTML href", '<a href="/sec/hsm">HSM</a>'],
    ["as a definition", "[HSM]\n\n[HSM]: /sec/hsm"],
    ["a definition a link uses, to a route naming nothing", "[Gone]\n\n[Gone]: gone"],
    ["with a query and a fragment", "[HSM](/sec/hsm?x=1#top)"],
    ["a slug holding a parenthesis, beside a visible page at the shorter route", "[Old](/guides/setup(old))"],
    ["a dotted file's stem, relative", "[Plan](../sec/2.0-plan)"],
    ["a dotted file's stem, root-relative", "[Plan](/sec/2.0-plan)"],
    ["a page under this page's own route, read as a site with trailing slashes reads it", "[Secret](secret)"],
    ["the same where the route without the slash is a visible page's", "[FAQ](faq)"],
    ["a route two pages share, one hidden", "[Shared](/shared)"],
    ["a route a page that didn't load shares with a visible one", "[Team](/team)"],
    // On GitHub a directory lists its files, a hidden page's among them.
    ["a directory under the knowledge root", "[Sec](../sec) and [Sec](../sec/)"],
  ])("hides %s", (_name, text) => {
    const out = hides(text);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toMatch(/HSM|Keys|Vault|Release|Broken|Gone|Old|Plan|Secret|FAQ|Shared|Team|Sec|Up/);
  });

  it.each([
    ["a visible page by its id route", "[Guide](/handbook)"],
    ["a visible page by its slug route", "[Welcome](/guides/welcome)"],
    ["a visible page by a relative route", "[Setup](setup)"],
    ["the same, root-relative", "[Setup](/guides/setup)"],
    ["the same with the docs prefix", "[Guide](/docs/handbook)"],
    // Resolved with `%2F` kept, then decoded and resolved again, as a server reads it.
    ["a route with an encoded slash after the docs prefix", "[Intro](/docs%2Fguides/intro)"],
    ["a route with an encoded slash after a dot-dot segment", "[Intro](..%2Fguides/intro)"],
    // `knowledge/..%2Fsrc` to a browser, then `src` to a server: the repo's own directory.
    ["a repo directory reached through an encoded slash", "[Source](../..%2Fsrc)"],
    ["a visible page by its slug, at a route a hidden page's file once had", "[Start](/start)"],
    ["the route a hidden page's slug moved it away from, now a visible page's", "[Setup](/guides/setup)"],
    ["a repo directory outside the knowledge root", "[Source](/src)"],
    ["a repo file outside the knowledge root", "[Build](/Makefile)"],
    ["an attachment", "![a](/knowledge/img/a.png) and ![b](../img/a.png)"],
    ["a dotted path naming nothing", "![x](/img/missing.png)"],
    ["an external URL", "[x](https://example.com/sec/hsm)"],
    ["an anchor", "[x](#sec-hsm)"],
    // Only a link CommonMark reads fails closed for naming nothing: these aren't links.
    ["a footnote", "The ceremony is yearly.[^1]\n\n[^1]: The board sets it."],
    ["a glossary line", "[HSM]: hardware security module"],
    ["a definition no link uses", "[spare]: nowhere"],
    ["words in brackets, then words in parentheses", "[sic](as written)"],
  ])("keeps %s", (_name, text) => {
    expect(hides(text)).toBe(text);
  });

  // Found by the fuzz: where a browser goes, not only the liberal reading.
  it.each([
    // No reference without its `;` in markdown: `#46md` is a fragment, the link is to `setup&`.
    ["a numeric reference without its `;`, its `#` a fragment", "[Setup](setup&#46md)"],
    // `\` reaches the href as `%5C`: `zz%5C..` is a segment, and `..` climbs out of it only.
    ["an escaped backslash, as a browser resolves it, to a hidden page", "[Handbook](zz&bsol;../../handbook-page.md)"],
    // `%2F` is no separator to a browser either: `zz%2F..` is one segment.
    ["an encoded slash, as a browser resolves it, to a hidden page", "[Handbook](zz%2F../../handbook-page.md)"],
    // Code review, round 7: decoded first it's the visible /handbook; as a browser resolves
    // it, /guides/handbook, a route naming nothing.
    ["an encoded slash, as a browser resolves it, to a route naming nothing", "[Guide](zz%2F../../handbook)"],
    // `%2F` isn't a separator to a URL parser: a path, not `//github.com/…`.
    ["an encoded slash that would read as a protocol-relative URL", "[Setup](/%2Fgithub.com/acme/knowledge/blob/main/knowledge/guides/setup)"],
    ["the same in an href", '<a href="/%2Fgithub.com/acme/knowledge/blob/main/knowledge/guides/setup">Setup</a>'],
  ])("hides %s", (_name, text) => {
    expect(hides(text)).toBe(RESTRICTED);
  });

  it("hides an href broken across lines inside a reference, as HTML reads it", () => {
    // `&#` then a line break is no reference: `#46;md` is a fragment, the link is to `setup&`.
    const out = hides('<a href="setup&#\n46;md">Setup</a>');
    expect(out.split("\n").every((l) => l.includes(RESTRICTED))).toBe(true);
  });

  it("hides a definition a redaction brings into effect", () => {
    // The first definition for `ref` is hidden, in a quote the first pass doesn't read; once
    // its line goes, the second one takes effect, to a route naming nothing.
    const out = hides("> [ref]: /sec/hsm\n\n[Shown][ref]\n\n[ref]: gone");
    expect(pageLinks(out), out).toEqual([]);
  });

  // Code review, round 1: the sweep removed a definition's line in a container, and the
  // reference using it stayed, showing its label as text.
  it.each([
    ["in a quote", "> [HSM]\n>\n> [HSM]: /sec/hsm"],
    ["in a list item, by another label", "- [Vault keys][vk]\n\n  [vk]: /vault"],
    ["in a quote, the label in another case and spacing", "> [The  HSM][hsm key]\n>\n> [HSM Key]: /sec/hsm"],
    ["in a quote, with spaces inside the brackets", "> [The HSM][ hsm key ]\n>\n> [HSM Key]: /sec/hsm"],
    // Code review, round 2: CommonMark folds case as Unicode does (ß is SS), and a label
    // may hold an escaped bracket.
    ["matched by Unicode case folding", "[HSM Straße]\n\n[HSM STRASSE]: /sec/hsm"],
    ["holding an escaped bracket, in a quote", "> [HSM a\\]b]\n>\n> [hsm A\\]B]: /sec/hsm"],
    ["holding an escaped opening bracket, in a quote", "> [HSM a\\[b]\n>\n> [hsm A\\[B]: /sec/hsm"],
    // Code review, round 3: `\\` is an escaped backslash, so the bracket after it opens a reference.
    ["after an escaped backslash, in a quote", "> \\\\[HSM]\n>\n> [HSM]: /sec/hsm"],
  ])("hides the label of a reference whose definition it hides, %s", (_name, text) => {
    const out = hides(text);
    expect(out).not.toMatch(/HSM|Vault/);
    expect(pageLinks(out)).toEqual([]);
  });

  // Code review, round 1, rebutted: whether a destination is a link is told by its value, so an
  // unused definition to the same route naming nothing goes with the broken link. It rendered
  // nothing, so the page shows the same; only the markdown agents read loses that line.
  // Code review, round 5: only what CommonMark reads as a reference to the label goes, not
  // an inline link whose text happens to be the label.
  it("keeps an inline link whose text is a hidden definition's label", () => {
    expect(hides("[HSM](https://vendor.example/hsm)\n\n[HSM]: /sec/hsm")).toMatch(/^\[HSM\]\(https:\/\/vendor\.example\/hsm\)/);
  });

  // Only a reference's own lines go, the rest of its paragraph stays: each line is matched
  // to the label as CommonMark matches it. Where none matches, the whole paragraph goes.
  it.each([
    ["by its label as written", ["First line.", "See [HSM] next.", "Last line."], "[HSM]", [0, 2]],
    // Code review, round 6: two references in one paragraph gave it twice.
    ["twice on one line", ["First line.", "See [HSM] and [HSM].", "Last line."], "[HSM]", [0, 2]],
    ["in another case", ["First line.", "See [hsm] next.", "Last line."], "[HSM]", [0, 2]],
    ["folded as Unicode folds case", ["First line.", "See [Straße] next.", "Last line."], "[STRASSE]", [0, 2]],
    ["holding an escaped bracket", ["First line.", "See [a\\]b] next.", "Last line."], "[A\\]B]", [0, 2]],
    ["with runs of space", ["First line.", "See [two   words] next.", "Last line."], "[TWO WORDS]", [0, 2]],
    ["wrapped across lines", ["First line.", "See [two", "words] next.", "Last line."], "[two words]", [0, 3]],
    // Read past the list item's indent: on its own, `     See [HSM]` would be indented code.
    ["in a list item's paragraph", ["- 1. item", "", "     See [HSM] next.", "     Last line."], "[HSM]", [0, 1, 3]],
    ["after an escaped backslash, beside a literal bracket", ["See \\\\[HSM] next.", "Write \\[HSM] literally."], "[HSM]", [1]],
    // A label holding what reads as a list marker on its own line: no line shows it, so all of it.
    ["holding `2)` at a line's start", ["- [HSM", "  2) more] next."], "[HSM 2) more]", []],
  ])("goes from a paragraph, %s, keeping the rest", (_name, lines, label, kept) => {
    const text = `${(lines as string[]).join("\n")}\n\n> ${label}: /sec/hsm`;
    const out = hides(text).split("\n");
    expect(out.slice(0, (lines as string[]).length).map((l, i) => (l.includes(RESTRICTED) ? -1 : i)).filter((i) => i >= 0), out.join("\n")).toEqual(kept);
    expect(out.join("\n")).not.toMatch(/See \[|words\]|more\]/);
  });

  // Found by the fuzz: once the definition's lines go, the second `[ref]:` follows a
  // paragraph's line and can't start a definition: it's a reference to a label that went.
  it("hides a reference a replaced line makes, to a label that went in an earlier pass", () => {
    const out = hides("[ref]\n\n[ref]:\n/sec/hsm\n[ref]:/guides/setup\n\n[ref]");
    expect(out).not.toMatch(/\[ref\]/);
  });

  // Code review, round 9: CommonMark is the judge of what's a definition and a reference.
  it("keeps references to a visible definition when a `]:` inside a paragraph names a hidden page", () => {
    const out = hides("Lead paragraph.\n[term]: /sec/hsm\n\n[term]: https://vendor.example/term\n\nUse [term].");
    expect(out.endsWith("Use [term].")).toBe(true);
    expect(out).not.toMatch(/sec\/hsm/);
  });

  // Merge gate, PR 53: a reference image is a reference too.
  it.each([
    ["a reference image", "![HSM]\n\n> [HSM]: /sec/hsm"],
    ["a full reference image", "![the HSM][HSM]\n\n> [HSM]: /sec/hsm"],
  ])("hides %s whose definition it hides", (_name, text) => {
    expect(hides(text)).not.toMatch(/HSM/);
  });

  // Merge gate, PR 53, round 2: a full reference's text wraps to the line before its label.
  it.each([
    ["in a quote", "> [HSM rotation procedure\n> details][ref]\n>\n> [ref]: /sec/hsm"],
    ["at the top level", "[HSM rotation procedure\ndetails][ref]\n\n[ref]: /sec/hsm"],
    ["as an image", "> ![HSM rotation\n> diagram][ref]\n>\n> [ref]: /sec/hsm"],
    // Merge gate, PR 53, round 3: text holding brackets of its own.
    ["its text holding brackets", "> [HSM rotation [draft]\n> details][ref]\n>\n> [ref]: /sec/hsm"],
    // Defined by its file path, which the first pass reads (and took the label alone, as a
    // shortcut reference).
    ["its text holding brackets, defined by file path", "> [HSM rotation [draft]\n> details][ref]\n>\n> [ref]: ../sec/hsm.md"],
    ["its text holding brackets on one line, defined by file path", "[HSM rotation [draft] details][ref]\n\n[ref]: ../sec/hsm.md"],
    // A `]` a code span holds closes nothing: the `]` before the label has no `[` to match,
    // so the reference takes its whole block.
    ["its text holding a code span with a bracket", "> [HSM `]` rotation\n> details][ref]\n>\n> [ref]: /sec/hsm"],
    // An image that gets no token stays an image (Codex, PR 54).
    ["as an image, its text holding a code span with a bracket", "> ![HSM `]` rotation][ref]\n>\n> [ref]: /sec/hsm"],
  ])("hides a full reference whose text wraps lines, %s", (_name, text) => {
    expect(hides(text)).not.toMatch(/HSM|details|diagram|draft/);
  });

  // Merge gate, PR 53, round 3: brackets are matched as they nest, escapes aside, so only the
  // reference's own lines go.
  it.each([
    ["brackets in its text", "Keep this line.\n[HSM [draft]\nrotation][ref]\n\n[ref]: /sec/hsm"],
    ["an escaped bracket in its text", "Keep this line.\n[HSM \\] rotation\ndetails][ref]\n\n[ref]: /sec/hsm"],
    ["a shortcut after an escaped bracket", "Keep this line.\nLiterally \\][ref] here.\n\n[ref]: /sec/hsm"],
  ])("keeps the rest of the paragraph around a reference, %s", (_name, text) => {
    const out = hides(text);
    expect(out.split("\n")[0]).toBe("Keep this line.");
    expect(out).not.toMatch(/HSM|rotation|details|Literally/);
  });

  // Merge gate, PR 53: read in its paragraph, a code span opened on the line before is code.
  it("keeps a label in code that spans lines, in a paragraph with a reference", () => {
    const out = hides("See [HSM].\nWrite `[HSM]\nliterally`.\n\n> [HSM]: /sec/hsm");
    expect(out.split("\n").slice(0, 3)).toEqual([RESTRICTED, "Write `[HSM]", "literally`."]);
  });

  it("keeps an inline link whose text is the label, in a paragraph with a reference", () => {
    const out = hides("[HSM](https://vendor.example/hsm) stays.\nSee [HSM].\n\n> [HSM]: /sec/hsm");
    expect(out.startsWith("[HSM](https://vendor.example/hsm) stays.\n")).toBe(true);
    expect(out).not.toMatch(/See \[HSM\]/);
  });

  it("keeps a label in code, in a paragraph with a reference", () => {
    const out = hides("Write `[HSM]` for it.\nSee [HSM].\n\n> [HSM]: /sec/hsm");
    expect(out.startsWith("Write `[HSM]` for it.\n")).toBe(true);
    expect(out).not.toMatch(/See \[HSM\]/);
  });

  // A backtick on the line before closes the one before `[HSM]`: in the paragraph, it's a
  // reference, though on its own line it would read as code. The paragraph goes whole.
  it("hides a reference that reads as code on its own line only", () => {
    const out = hides("See ` this\n` [HSM] `x`\n\n> [HSM]: /sec/hsm");
    expect(out).not.toMatch(/HSM/);
  });

  it("keeps an inline link whose text is the label, beside a paragraph with a reference", () => {
    const out = hides("[HSM](https://vendor.example/hsm)\n\nSee [HSM].\n\n> [HSM]: /sec/hsm");
    expect(out.startsWith("[HSM](https://vendor.example/hsm)\n\n")).toBe(true);
    expect(out).not.toMatch(/See \[HSM\]/);
  });

  it("takes an unused definition sharing a broken link's destination with it, though it rendered nothing", () => {
    const out = hides("[Broken](gone)\n\n[term]: gone");
    expect(out.startsWith(RESTRICTED)).toBe(true);
    expect(pageLinks(out)).toEqual([]);
  });

  it("hides a chain of definitions each redaction brings into effect, past a few passes", () => {
    // Each pass brings the next into effect; past a few, every route naming nothing goes.
    const chain = Array.from({ length: 6 }, (_, i) => `> [ref]: gone-${i}`).join("\n>\n");
    const out = hides(`${chain}\n\n[Shown][ref]`);
    expect(pageLinks(out), out).toEqual([]);
  });

  it("sweeps until nothing changes, and past a few passes once more, liberally", () => {
    const calls: boolean[] = [];
    // A sweep that never settles: each strict pass changes the text.
    const out = untilStable("x", (text, liberal) => {
      calls.push(liberal);
      return liberal ? "settled" : `${text}x`;
    });
    expect(out).toBe("settled");
    expect(calls).toEqual([false, false, false, true]);
    // One that settles stops there.
    expect(untilStable("x", (text) => (text.length < 3 ? `${text}x` : text))).toBe("xxx");
    // The liberal pass fails closed on a route naming nothing that isn't a link.
    const sweep = redactionSweep(from, site, nina);
    expect(sweep("[term]: gone", false)).toBe("[term]: gone");
    expect(sweep("[term]: gone", true)).toBe(RESTRICTED);
  });

  // Code review, round 2, rebutted: link syntax in code isn't a link, but a hidden page's
  // route there goes, as a hidden page's path in code does: a route hides "wherever a
  // destination stands" (security model). The owner's "links only" is about a route
  // mentioned bare (`see /vault`), which stays.
  it("hides a hidden page's route in link syntax inside code, and keeps a bare mention", () => {
    expect(hides("`[Vault](/vault)`")).toContain(RESTRICTED);
    expect(hides("see /vault and /sec/hsm")).toBe("see /vault and /sec/hsm");
  });

  it("sweeps again when a pass changes what the rest means", () => {
    // The fence names a hidden page, so its line goes; then what was code is markdown, and
    // its link, to a route naming nothing, is a link.
    const out = hides("```knowledge/sec/hsm.md\n[Gone](gone)\n```");
    expect(out).not.toMatch(/Gone/);
    expect(pageLinks(out)).toEqual([]);
  });

  // Code review, round 3: probes appended after the text would be code if it ends in a
  // fence it never closes, as redaction can leave it; they go first.
  it("the oracle's label check sees a reference left before a fence that never closes", () => {
    const original = "[HSM]\n\n[HSM]: /sec/hsm\n\n```";
    expect(labelsLeft(original, "[HSM]\n\n```", from, site, nina)).toEqual(["a reference's label shows: [HSM]", 'a reference\'s text shows, on line 1: "[HSM]"']);
    expect(labelsLeft(original, hides(original), from, site, nina)).toEqual([]);
  });

  // Merge gate, PR 53, round 3: the label went, its text stayed, and the label check saw no
  // reference left. A line holding part of one, kept, is a leak.
  it("the oracle sees a full reference's text left on a line of its own", () => {
    const original = "> [HSM rotation [draft]\n> details][ref]\n>\n> [ref]: /sec/hsm";
    const out = `> [HSM rotation [draft]\n> ${RESTRICTED}\n>\n> ${RESTRICTED}`;
    expect(labelsLeft(original, out, from, site, nina)).toEqual(['a reference\'s text shows, on line 1: "> [HSM rotation [draft]"']);
    expect(labelsLeft(original, hides(original), from, site, nina)).toEqual([]);
  });

  // The long fuzz, PR 54: replacing an `<img>` that started an HTML block made the next line,
  // text before, a reference; the original references the label elsewhere. It shows the same.
  it("the oracle's label check leaves a reference redaction made, of a label referenced elsewhere", () => {
    const original = '<img src="x.png" alt="x">\n[runbook][ref]\n\n[ref]: /sec/hsm\n\n[ref]';
    const out = `${RESTRICTED}\n[runbook][ref]\n\n${RESTRICTED}\n\n${RESTRICTED}`;
    expect(labelsLeft(original, out, from, site, nina)).toEqual([]);
    expect(labelsLeft(original, `${RESTRICTED}\n[runbook][ref]\n\n${RESTRICTED}\n\n[ref]`, from, site, nina)).toEqual(["a reference's label shows: [REF]", 'a reference\'s text shows, on line 6: "[ref]"']);
  });

  it("the oracle's text check leaves a line beside a reference, and one that only adds links", () => {
    // `<div>` can interrupt a paragraph and `<qqq>` can't: changed, the next line is a link.
    const original = "Intro words.\n[HSM][ref]\n<div>\n[x][ref]\n\n[ref]: /sec/hsm";
    const out = `Intro words.\n${RESTRICTED}\n<div>\n[x][ref]\n\n${RESTRICTED}`;
    expect(labelsLeft(original, out, from, site, nina)).toEqual([]);
  });

  // Code review, round 9: the round 3 case had it as a definition, but after `\\` the line
  // starts with `\`, so CommonMark reads no definition (its refmap is empty): `[HSM]` was a
  // reference to nothing, text before and after. The line naming the hidden route goes.
  it("takes a line that only looks like a definition, and leaves the text it isn't a reference for", () => {
    const out = hides("> [HSM]\n>\n> \\\\[HSM]: /sec/hsm");
    expect(out).toBe(`> [HSM]\n>\n> ${RESTRICTED}`);
  });

  it("keeps an escaped bracket, which opens no reference, in a quote", () => {
    expect(hides("> Write \\[HSM] literally.\n>\n> [HSM]: /sec/hsm")).toMatch(/^> Write \\\[HSM\] literally\./);
  });

  it("hides a reference before a colon, on a line that can't start a definition", () => {
    // Inside a paragraph, `[HSM]:note` is a reference, not a definition: it goes with its definition.
    expect(hides("See this\n[HSM]:note\n\n[HSM]: /sec/hsm")).not.toMatch(/HSM/);
  });

  it("leaves what follows a hidden link that reads like a definition once redacted", () => {
    expect(hides("[HSM](../sec/hsm.md): how keys rotate")).toBe(`${RESTRICTED}: how keys rotate`);
  });

  it("keeps every route for a caller who can see the page", () => {
    const sam: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
    for (const text of ["[HSM](/sec/hsm)", "[Keys](/sec/keys)", "[Vault](/vault)", "[Release](/1.0-release)"]) expect(redactLinks(text, from, site, sam)).toBe(text);
  });

  it("reads a relative route from the page's own URL, where its slug puts it", () => {
    // welcome-page.md sits at the root, but its slug serves it at /guides/welcome, so
    // `setup` there is /guides/setup: visible.
    expect(hides("[Setup](setup)", "knowledge/welcome-page.md")).toBe("[Setup](setup)");
    // From its file's directory, `sec/hsm` would be the hidden page; from its URL it names nothing.
    expect(hides("[HSM](sec/hsm)", "knowledge/welcome-page.md")).toContain(RESTRICTED);
    // Review, round 4: guides/moved-src.md is served at /moved/intro, so `secret` is
    // /moved/secret, a hidden page's slug. From its file's directory it names nothing.
    expect(hides("[Secret](secret)", "knowledge/guides/moved-src.md")).toBe(RESTRICTED);
    // A dotted file's stem from its file's directory, where the page's URL reads nothing.
    expect(hides("[Plan](sec/2.0-plan)", "knowledge/welcome-page.md")).toBe(RESTRICTED);
    // A browser clamps `..` at the site's root: the index, visible.
    expect(hides("[Up](../../../..)")).toBe("[Up](../../../..)");
    // Out of the repo and back into its directory: the host's files don't decide, so it
    // names nothing and fails closed.
    expect(hides(`[Up](/../${basename(site.root)}/src)`)).toBe(RESTRICTED);
    // From guides/setup.md, `faq` is guides/faq (visible) or guides/setup/faq (nothing).
    expect(hides("[FAQ](faq)", "knowledge/guides/setup.md")).toBe("[FAQ](faq)");
  });
});

describe("link redaction: a destination holding the next one's opener", () => {
  // Each destination was read no further than the next `](` or `]:`, so `[v]:` over `[ref]:`
  // read the route `[ref`, not CommonMark's `[ref]:`, and the hidden page there kept its link.
  const sec = (fm: Record<string, unknown>) => page({ owner_team: "security", acl: "security", ...fm });
  const site = makeRepo(
    {
      ...INDEX,
      "knowledge/runbooks/deploy-legacy.md": page({ id: "deploy-legacy", title: "Deploy legacy" }),
      "knowledge/sec/label.md": sec({ id: "label", title: "Label", slug: "/runbooks/[ref]:" }),
      "knowledge/sec/link.md": sec({ id: "link", title: "Link", slug: "/runbooks/a](b)" }),
      "knowledge/ok.md": page({ id: "ok", title: "OK", slug: "/runbooks/[ok]:" }),
      "knowledge/ok8.md": page({ id: "ok8", title: "OK 8", slug: `/runbooks/${"[ok]:".repeat(8)}` }),
      "knowledge/ok9.md": page({ id: "ok9", title: "OK 9", slug: `/runbooks/${"[ok]:".repeat(9)}` }),
    },
    { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` },
  );
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/runbooks/deploy-legacy.md";

  it.each([
    ["a definition whose destination, on the next line, holds `]:`", "[v]:\n[ref]:\n\n[v]", `${RESTRICTED}\n${RESTRICTED}\n\n${RESTRICTED}`],
    // The pass in place reads `a](b)` whole, its parentheses paired as CommonMark pairs them.
    ["an inline link whose destination holds `](`", "see [x](a](b)) now", `see ${RESTRICTED} now`],
    // And where the first pass can't read the link at all (its text holds brackets).
    ["the same, its text holding brackets", "see [x [y]](a](b)) now", RESTRICTED],
    ["the same, an angle destination", "see [x [y]](<a](b)>) now", RESTRICTED],
  ])("%s", (_name, text, redacted) => {
    expect(leaks(text, from, site, nina), "the case reaches the hidden page").not.toEqual([]);
    const out = redactLinks(text, from, site, nina);
    expect([...leaks(out, from, site, nina), ...labelsLeft(text, out, from, site, nina)]).toEqual([]);
    expect(out).toBe(redacted);
  });

  it("keeps the same to a visible page's route", () => {
    for (const text of ["[v]:\n[ok]:\n\n[v]", "see [x]([ok]:) now"]) expect(redactLinks(text, from, site, nina)).toBe(text);
  });

  it("fails closed for one holding more than eight of them, unread", () => {
    // Each is read up to the ninth opener after it, so a run of them stays linear. Both routes
    // are visible pages': eight held is read, nine fails closed all the same.
    expect(redactLinks(`[v]:\n${"[ok]:".repeat(8)}\n\n[v]`, from, site, nina), "eight held, read").toBe(`[v]:\n${"[ok]:".repeat(8)}\n\n[v]`);
    expect(redactLinks(`[v]:\n${"[ok]:".repeat(9)}\n\n[v]`, from, site, nina)).toBe(`${RESTRICTED}\n${RESTRICTED}\n\n${RESTRICTED}`);
  });

  it("reads no destination over a line end after a `\\`, which escapes none", () => {
    // `a\` is the whole destination (CommonMark's holds no line end): read on over it, it ran
    // into the nine openers below, and failed closed.
    const text = `[v]: a\\\n${"[ok]:".repeat(9)}`;
    expect(redactLinks(text, from, site, nina)).toBe(text);
  });
});

describe("link redaction: a hidden link's label, lines above its destination", () => {
  // The sweep took a destination's own lines, so a label wrapped onto the line above kept
  // it (`[Secret`) wherever the pass in place couldn't read the link: brackets in its text.
  // A path's name sweep took the lines above by the words it reads back; a route's, nothing.
  const sec = (fm: Record<string, unknown>) => page({ owner_team: "security", acl: "security", ...fm });
  const site = makeRepo({
    ...INDEX,
    "knowledge/runbooks/deploy-legacy.md": page({ id: "deploy-legacy", title: "Deploy legacy" }),
    "knowledge/sec/x.md": sec({ id: "x", title: "X", slug: "/runbooks/hidden-route" }),
  });
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/runbooks/deploy-legacy.md";
  it.each([
    ["a label that wraps and holds brackets", "Intro.\n\n[Secret\n[page]](hidden-route)\n\nAfter.", `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n\nAfter.`],
    ["the same as an image", "Intro.\n\n![Secret\n[page]](hidden-route)", `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same in a quote", "> Intro.\n>\n> [Secret\n> [page]](hidden-route)", `> Intro.\n>\n> ${RESTRICTED}\n> ${RESTRICTED}`],
    ["a `[` in a tag's attribute in the label", 'Intro.\n\n[Secret\n<span title="["> [page]](hidden-route)', `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
  ])("goes with its paragraph: %s", (_name, text, redacted) => {
    expect(leaks(text, from, site, nina), "the case reaches the hidden page").not.toEqual([]);
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  // Where no link is, only the destination's lines go, as before.
  it.each([
    ["in code", "```\n[Secret\n[page]](hidden-route)\n```", `\`\`\`\n[Secret\n${RESTRICTED}\n\`\`\``],
    // A `]` closes no `[` across a blank line, or above its block.
    ["after a `[` left open paragraphs above", "[open\n\nIntro.\n\nSee\nx]](hidden-route) now", `[open\n\nIntro.\n\nSee\n${RESTRICTED}`],
    ["after a `[` in the heading above", "# [Heading\n[x]](hidden-route)", `# [Heading\n${RESTRICTED}`],
  ])("takes only the destination's line where no link is: %s", (_name, text, redacted) => {
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  it("takes a label from its own line, a backtick in a paragraph above notwithstanding", () => {
    // A code span can hold a bracket only in its own paragraph: one above sends no label to
    // its block's start.
    const text = "Use `x`.\n\nIntro line\n[Secret [x]](hidden-route)";
    expect(redactLinks(text, from, site, nina)).toBe(`Use \`x\`.\n\nIntro line\n${RESTRICTED}`);
  });
});

describe("link redaction: a tag a browser reads across blocks", () => {
  // The sweep took a hidden tag's lines, but an anchor's text, its label, may stand blocks
  // below its tag, and a tag still open at the end of the markdown is closed by the
  // renderer's next tag. HTML hunt: 220 of 44,928 texts kept the label on main.
  const sec = (fm: Record<string, unknown>) => page({ owner_team: "security", acl: "security", ...fm });
  const site = makeRepo({
    ...INDEX,
    "knowledge/runbooks/deploy-legacy.md": page({ id: "deploy-legacy", title: "Deploy legacy" }),
    "knowledge/sec/x.md": sec({ id: "x", title: "X", slug: "/runbooks/hidden-route" }),
  });
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/runbooks/deploy-legacy.md";
  const P = RESTRICTED;
  it.each([
    // `<a href="…"` and `<p>` are one tag to a browser; the text after it, `Secret`, its label.
    ["an anchor's text blocks below its tag", '<div>\n<a href="hidden-route"\n\n<p>\n\n>Secret</a>\n\nAfter.', `<div>\n${P}\n${P}\n${P}\n${P}\n>${P}\n\nAfter.`],
    ["the same past a comment", '<div>\n<a href="hidden-route"\n\n<!-- c -->\n\n>Secret</a>\n\nAfter.', `<div>\n${P}\n${P}\n${P}\n${P}\n>${P}\n\nAfter.`],
    ["an anchor's text on the lines below, its href unquoted", "<a href=hidden-route>\nSecret\n</a>\n\nAfter.", `${P}\n${P}\n${P}\n\nAfter.`],
    // Inline in a paragraph, as CommonMark reads a whole tag, it renders too.
    ["an inline anchor's text wrapped to the next line", "Intro <a href=hidden-route>Rotation\nSecret</a> after.\n\nAfter.", `${P}\n${P}\n\nAfter.`],
  ])("%s", (_name, text, redacted) => {
    expect(leaks(text, from, site, nina), "the case reaches the hidden page").not.toEqual([]);
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  it("an image still open at the end, its alt above its src", () => {
    // Rendered, the paragraph's `</p>` closes the `<img>`, whose alt holds the lines between.
    // Read to the end, so the lines after it go too.
    const text = "<div>\n<img alt='Secret\n\n<!-- c -->\n\n' src='hidden-route'\n' x='y'\n\nAfter.";
    expect(leaks(text, from, site, nina), "the case reaches the hidden page").not.toEqual([]);
    const out = redactLinks(text, from, site, nina);
    expect([...leaks(out, from, site, nina), ...labelsLeft(text, out, from, site, nina)]).toEqual([]);
    expect(out).toBe(`<div>\n${P}\n${P}\n${P}\n${P}\n${P}\n${P}\n${P}\n${P}`);
  });

  // The oracle's own checks, on what main left of these.
  it("the oracle reads an attribute a browser assembles across blocks", () => {
    // Main kept this text whole: the `src` is only in a paragraph's text to commonmark.js.
    const text = "<div>\n<img alt='Secret\n\n<!-- c -->\n\n' src='hidden-route'\n' x='y'";
    expect(leaks(text, from, site, nina)).toEqual(['html "hidden-route" → a route naming a hidden page']);
  });

  it("the oracle sees an anchor's text left, below its tag", () => {
    const text = '<div>\n<a href="hidden-route"\n\n<p>\n\n>Secret</a>';
    const main = `<div>\n${P}\n${P}\n${P}\n\n>Secret</a>`;
    expect(labelsLeft(text, main, from, site, nina)).toEqual(['a hidden link\'s text shows: "Secret"']);
    expect(labelsLeft(text, redactLinks(text, from, site, nina), from, site, nina)).toEqual([]);
  });

  // Codex, on this branch: in code, an anchor is text, and its "text" no label. Read through
  // to the end, a code example's unclosed anchor took the rest of the page, its fence too.
  it.each([
    ["in a fenced code block", "```\n<a href=hidden-route>\n```\n\nPublic instructions.\n\n## More", `\`\`\`\n${P}\n\`\`\`\n\nPublic instructions.\n\n## More`],
    ["in a code span", "Use `<a href=hidden-route>` to link it.\n\nPublic instructions.", `${P}\n\nPublic instructions.`],
    ["the same, a `</a>` far below", "Use `<a href=hidden-route>` to link it.\n\nPublic instructions.\n\nEnd with `</a>`.", `${P}\n\nPublic instructions.\n\nEnd with \`</a>\`.`],
    // Round 2: told apart by their text, the same tag in code and inline were one.
    ["in code, the same anchor inline below", "```\n<a href=hidden-route>\n```\n\nPublic instructions.\n\nSee <a href=hidden-route>Rotation\nSecret</a> here.", `\`\`\`\n${P}\n\`\`\`\n\nPublic instructions.\n\n${P}\n${P}`],
    // And a tag still open at the end: in code, CommonMark escapes it, so no tag renders, and a
    // route in code is no link: kept, as on main.
    ["an image never closed, in a fenced code block", '```\n<img src="hidden-route"\n```\n\nPublic instructions.', '```\n<img src="hidden-route"\n```\n\nPublic instructions.'],
    ["the same in a code span", 'Use `<img src="hidden-route"` here.\n\nPublic instructions.', 'Use `<img src="hidden-route"` here.\n\nPublic instructions.'],
    // Round 3: an HTML block's comment, or a script's text, holds no element either.
    ["an anchor never closed, in a comment", "<!--\n<a href=hidden-route>\n-->\n\nPublic instructions.", `<!--\n${P}\n-->\n\nPublic instructions.`],
    ["an anchor never closed, in a script", "<script>\nvar a = '<a href=hidden-route>';\n</script>\n\nPublic instructions.", `<script>\n${P}\n</script>\n\nPublic instructions.`],
    // Round 6: nor, inline, does a `<textarea>`'s text, which CommonMark reads as tags.
    ["an anchor in an inline textarea, a `</a>` far below", "Intro <textarea><a href=hidden-route></textarea>\n\nPublic instructions.\n\n</a>", `${P}\n\nPublic instructions.\n\n</a>`],
    // Round 7: nor does another tag's attribute, one CommonMark's tag pattern doesn't read whole.
    ["an anchor in another tag's attribute, a `</a>` in code far below", '<div @click="noop" title="<a href=hidden-route>">\n\nPublic instructions.\n\n```\n</a>\n```', `${P}\n\nPublic instructions.\n\n\`\`\`\n</a>\n\`\`\``],
    // Round 4: `</scripture>` ends no script.
    ["the same after a longer end tag", "<script>\nconst e = '</scripture>'; const a = '<a href=hidden-route>';\n</script>\n\nPublic instructions.\n\n</a>", `<script>\n${P}\n</script>\n\nPublic instructions.\n\n</a>`],
  ])("takes only an anchor's own lines where it's no HTML: %s", (_name, text, redacted) => {
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  // Codex, rounds 3 and 4: a browser closes an anchor at the next link, a markdown one's, a
  // reference's or an autolink too, before any `</a>` below; an image inside it closes nothing.
  it.each([
    ["at a markdown link below", "<a href=hidden-route>\nSecret\n\n[Public](https://example.com)\n\nPublic instructions.\n\n</a>", `${P}\n${P}\n\n[Public](https://example.com)\n\nPublic instructions.\n\n</a>`],
    ["at a raw anchor below", "<a href=hidden-route>\nSecret\n\n<a href=https://example.com>Public</a>\n\nPublic instructions.", `${P}\n${P}\n\n<a href=https://example.com>Public</a>\n\nPublic instructions.`],
    // Round 12: a `<script>` in an attribute opens no script, and an end tag is found in the
    // text itself (lower case lengthens `İ`).
    ["at an anchor after one whose attribute holds `<script>`", '<a href=hidden-route title="<script>">\nSecret\n<a href=https://example.com>\nPublic label\n</a>\n\nPublic instructions.', `${P}\n${P}\n<a href=https://example.com>\nPublic label\n</a>\n\nPublic instructions.`],
    ["at an anchor after an inline textarea of letters lower case lengthens", `Intro <a href=hidden-route>Secret <textarea>${"İ".repeat(100)}</textarea> <a href=https://example.com>Public\nlabel</a> more\n\nPublic instructions.\n\n</a>`, `${P}\nlabel</a> more\n\nPublic instructions.\n\n</a>`],
    // Round 13: a raw-text element ends no sooner than its opening tag does.
    ["not at an anchor in a textarea whose attribute names its end tag", 'Intro <textarea title="</textarea>"><a href=hidden-route></textarea>\n\nPublic instructions.\n\n</a>', `${P}\n\nPublic instructions.\n\n</a>`],
    // Round 11: in the anchor's own paragraph, its tag holds no link after it.
    ["at a markdown link in its own paragraph", "<a href=hidden-route>Secret\n[Public](https://example.com)\n\nPublic instructions.\n\n</a>", `${P}\n[Public](https://example.com)\n\nPublic instructions.\n\n</a>`],
    ["at a reference below", "<a href=hidden-route>\nSecret\n\n[Public][pub]\n\nPublic instructions.\n\n</a>\n\n[pub]: https://example.com", `${P}\n${P}\n\n[Public][pub]\n\nPublic instructions.\n\n</a>\n\n[pub]: https://example.com`],
    ["at an autolink below", "<a href=hidden-route>\nSecret\n\n<https://example.com>\n\nPublic instructions.\n\n</a>", `${P}\n${P}\n\n<https://example.com>\n\nPublic instructions.\n\n</a>`],
    ["not at an image", "<a href=hidden-route>\nSecret\n\n![icon](x.png) More secret\n\n</a>\nAnd more.", `${P}\n${P}\n${P}\n${P}\n${P}\n${P}\nAnd more.`],
    // Round 5: an email autolink is a link too, and an escaped `!` makes none an image.
    ["at an email autolink below", "<a href=hidden-route>\nSecret\n\n<public@example.com>\n\nPublic instructions.\n\n</a>", `${P}\n${P}\n\n<public@example.com>\n\nPublic instructions.\n\n</a>`],
    // (The `!` is the hidden anchor's text, so the lines to it go; the rest stays.)
    ["at a link after an escaped `!`", "<a href=hidden-route>\nSecret\n\n\\![Public](https://example.com)\n\nPublic instructions.\n\n</a>", `${P}\n${P}\n${P}\n${P}\n\nPublic instructions.\n\n</a>`],
    // Never closed, a browser links the rest of the page (the owner's decision, 2026-11-30; it was
    // a known gap, only its tag going, since every closer the sweep then misread took the rest).
    ["never closed: the rest of the page", "<a href=hidden-route>\nSecret\n\nPublic instructions.", `${P}\n${P}\n${P}\n${P}`],
  ])("ends an anchor where a browser does: %s", (_name, text, redacted) => {
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  it("takes an anchor's lines to its own `</a>`, and no further", () => {
    const text = "<a href=hidden-route>\nSecret\n</a>\nKept.\n\n<a href=https://example.com>Example</a>";
    expect(redactLinks(text, from, site, nina)).toBe(`${P}\n${P}\n${P}\nKept.\n\n<a href=https://example.com>Example</a>`);
  });
});

describe("link redaction: a pass in place never changes the blocks the sweep reads", () => {
  // The pass in place cut a span out and the sweep then read what was left: where the cut ended
  // a block elsewhere (a fence's closer gone, an HTML block's end tag) the rest of the page read
  // as code, a hidden link there was no link to the sweep, and its label stayed. And where it
  // cut an anchor's opening tag whose text a browser carries into the next block, that text
  // stayed. Found by the mirror's differential fuzz and review (PR 108), on main too. A route
  // here: the sweep's path reading takes the lines above by the words it reads back, a
  // route's nothing.
  const sec = (fm: Record<string, unknown>) => page({ owner_team: "security", acl: "security", ...fm });
  const site = makeRepo({
    ...INDEX,
    "knowledge/runbooks/deploy-legacy.md": page({ id: "deploy-legacy", title: "Deploy legacy" }),
    "knowledge/sec/x.md": sec({ id: "x", title: "X", slug: "/runbooks/hidden-route" }),
  });
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/runbooks/deploy-legacy.md";
  // The text of the hidden links a browser shows: commonmark.js's HTML, as domino builds it
  // (a browser reopens an anchor left open in each block after it).
  const shown = (text: string, href = "hidden-route") =>
    Array.from(createDocument(new HtmlRenderer().render(new Parser().parse(text))).querySelectorAll(`a[href="${href}"]`))
      .map((a) => a.textContent)
      .join(" ");
  const H = "hidden-route";
  it.each([
    // A `[` in a fence paired with a `]` after it: cut in place, the fence's closer went.
    ["a link from a `[` in a fence", `\`\`\`\n[x\n\`\`\`\ny](${H})\n\nIntro.\n[Signing [v2]\nkeys](${H})`, "Signing"],
    ["an anchor in a fence, to a `</a>` in prose", `\`\`\`html\n<a href="${H}">\n\`\`\`\n\nClose it with \`</a>\`.\n\n[Signing [v2]\nkeys](${H})`, "Signing"],
    // Round 5: an `<object>` (or `<marquee>`) in a whole link puts a marker in the `</a>`'s way: the
    // anchor stays open, and the text after the link is its.
    ["a link holding an `<object>`", `[Tok6<object>](${H}) Tok7`, "Tok7"],
    ["a link holding a `<marquee>`", `[Tok6<marquee>](${H}) Tok7`, "Tok7"],
    ["a link holding an anchor and an `<object>`", `[<a href="${H}">Tok6<object>](${H}) Tok7`, "Tok7"],
    // Round 6: the same in an anchor, whose `</a>` then ends nothing; and one in a value, which ends
    // no anchor either.
    ["an anchor holding an `<object>`", `<a href="${H}">Tok6<object></a> Tok7`, "Tok7"],
    ["an anchor holding a `<marquee>`", `<a href="${H}">Tok6<marquee></a> Tok7`, "Tok7"],
    ["an anchor whose first `</a>` is in a value", `<a href="${H}">Tok6<span title="</a>"> Tok7</a> more`, "Tok7"],
    // Round 8: a link CommonMark reads no link from at its `[` (a code span's) goes to the sweep,
    // and with it its whole block, as on main: what the sweep under-reads in it (a raw `<xmp>`, a
    // `</a>` in code, an anchor never closed) is gone with the block.
    ["a link holding an `<xmp>` from before a code span's `[`", `[Tok1<xmp> \`[\` x](${H})\nTok7`, "Tok7"],
    ["a link holding a `<textarea>` from before a code span's `[`", `[Tok1<textarea> \`[\` x](${H})\nTok7`, "Tok7"],
    ["an anchor to a `</a>` in code, in the block of a link left whole", `[Tok1 \`[\` x](${H}) <a href="${H}">Tok6 \`</a>\`\nTok7</a>`, "Tok7"],
    ["an anchor never closed, in the block of a link left whole", `[Tok1 \`[\` x](${H}) <a href="${H}">Tok6\nTok7`, "Tok7"],
    // Its block moved up by a cut above that took two line breaks: read where it was, its first
    // lines after the destination's stayed.
    ["an `<xmp>` link's block, below a link cut over three lines", `See [Rotation\nkey\npolicy](${H}) first.\n\n[Tok1<xmp> \`[\` x](${H})\nTok7\nmore`, "Tok7"],
    // Round 9: owed lines moved through the anchor pass's cut over three lines, and owed by the
    // reference pass alone (a reference gets no reach).
    ["an `<xmp>` link's block, below an anchor cut over three lines", `See <a href="${H}">Rotation\nkey\npolicy</a> first.\n\n[Tok1<xmp> \`[\` x](${H})\nTok7\nmore`, "Tok7"],
    ["a reference holding an `<object>`", `[Tok6<object>][ref]\nTok7\n\n[ref]: ${H}`, "Tok7"],
    ["a reference holding an `<object>`, in the block of a link left whole", `[Tok1 \`[\` x](${H}) [Tok6<object>][ref]\nTok7\n\n[ref]: ${H}`, "Tok7"],
    // Round 7: the same, the text after on the next line or block, where the anchor (kept open
    // by the `<object>`) runs on: the sweep reads such a link or anchor to the text's end.
    ["a link holding an `<object>`, the text after on its next line", `[Tok6<object>](${H})\nTok7`, "Tok7"],
    ["a link holding an `<object>` from before a code span's `[`", `[Tok1<object> \`[\` x](${H})\nTok7`, "Tok7"],
    // And to the next block: the owed block is the link's own.
    ["a link holding an `<object>`, the next block after", `[Tok6<object>](${H})\n\nTok7`, "Tok7"],
    ["a link holding an `<object>` from before a code span's `[`, the next block after", `[Tok1<object> \`[\` x](${H})\n\nTok7`, "Tok7"],
    ["an anchor holding an `<object>`, the next block after", `<a href="${H}">Tok6<object></a>\n\nTok7`, "Tok7"],
    ["an anchor holding an `<object>` in the block of a link left whole", `[Tok1 \`[\` x](${H}) <a href="${H}">Tok6<object></a>\nTok7`, "Tok7"],
    // In one block, but the cut held the `</pre>` that ended it.
    ["a link through an HTML block's end tag", `<pre>[x\n</pre> y](${H})\n\nIntro.\n[Signing [v2]\nkeys](${H})`, "Signing"],
    // A tag start in it, the span is the sweep's; but `?>` is none, and a browser ends `<?` at the
    // next `>`, so what CommonMark then reads as the HTML block's shows.
    ["a link through a processing instruction's end", `<?php\n[x ?> y](${H})\n\nIntro, a > b.\n[Signing [v2]\nkeys](${H})`, "Signing"],
    // The link (from a code span's `[`) went with its block, the anchor's tag too: `Tok7`, past
    // the block quote that ends the item's paragraph, is the anchor's text.
    ["an anchor in the block of a link that goes", `1. [Tok1 \`[\` x](${H}) <a href="${H}">Tok6\n    >\nTok7</a>`, "Tok7"],
    // No link holds that `[`, so the span went in place, and the anchor's tag with it.
    ["an anchor in a span cut in place", `1. \`[\` <a href="${H}">Tok6](${H})\n    >\nTok7</a>`, "Tok7"],
    // Review: cut, the code span's closer went, and the backtick before the tag paired with the
    // one after it: the tag read as code, and no pass after read the anchor.
    ["an anchor in the block of a link that goes, a code span after it", `1. [Tok1 \`[\` x](${H}) <a href="${H}">Tok6 \`y\`\n    >\nTok7</a>`, "Tok7"],
    // Review: cut, the `</a>` that ended an anchor before it went, and the sweep took that one's tag alone.
    ["a link cut in place with the `</a>` an anchor before it ends at", `1. <a href="${H}">Tok6\n    >\nTok7 [x </a> y](${H})`, "Tok7"],
    ["an anchor cut with the `</a>` an anchor before it ends at", `1. <a href="${H}">Tok6\n    >\nTok7 <a href="${H}">x</a>`, "Tok7"],
    // Review: a line holding two blocks, by a lone `\r`, took the last alone (the block replaced
    // whole, a path since gone: the sweep's now).
    ["the block of a link that goes, on a line holding two", `[Signing\nkeys \`[\` x](${H})\r\rTail`, "Signing"],
    // Review, round 2: a cut in place took a backtick, or a comment's `-->`, and the one before it
    // paired with one after it, over the tag: the sweep read it as code.
    ["a link cut in place, a code span's backtick with it", `1. \`x [a\`b](${H}) <a href="${H}">Tok6 \`y\`\n    >\nTok7</a>`, "Tok7"],
    ["a link cut in place, a comment's end with it", `1. <!-- c [x --> y](${H}) <a href="${H}">Tok6 -->\n    >\nTok7</a>`, "Tok7"],
    // Round 2: an anchor's tag after `[y](`, which no link reads (no `)`), so a tag after all.
    ["an anchor after an angle bracket no link reads", `1. [Tok1 \`[\` x](${H}) [y](<a href="${H}">Tok6\n    >\nTok7</a>`, "Tok7"],
    // Round 2: the placeholder read as a definition whose title ran over the lines after; the
    // sweep took the last, which ended the title, and the lines between showed.
    ["a placeholder read as a definition, its title over the lines after", `[Rotation](${H}): see "\n[Signing\nkeys [v2]](${H}) "`, "Signing"],
    // Round 2: an anchor whose `</a>` the pass didn't read (past 4,000 characters), and one cut after it.
    ["an anchor cut after one whose `</a>` is far", `1. <a href="${H}">Tok6\n    >\nTok7 ${"z".repeat(4000)} <a href="${H}">x</a>`, "Tok7"],
    // Round 2: a block replaced whole on a line holding the next block's start, by a lone `\r` (a
    // path since gone: the sweep's now).
    ["the block of a link that goes, a fence opening after it on its line", `[Tok1 \`[\` x](${H})\r\`\`\`\nfoo\n\`\`\`\n\nIntro.\n[Signing [v2]\nkeys](${H})`, "Signing"],
    // And an anchor cut whole, its text holding the `</pre>` (a browser reopens the anchor past it).
    ["an anchor through an HTML block's end tag", `<pre>\n<a href="${H}">x</pre> y</a>\n\nIntro.\n[Signing [v2]\nkeys](${H})`, "Signing"],
    // Round 3: no link holds the `[`, so what follows `](` is no angle destination but an anchor's
    // tag (to a path under the root that names no page, so hidden).
    ["an anchor's tag after `](<`, where no link is", "1. `[` x](<a href=../sec/x.md>)Tok6\n    >\nTok7</a>", "Tok7", "../sec/x.md"],
    // Round 4: the link a span holding a tag starts runs on past it, past a `\]` (or a `](` in a
    // code span, or in the tag's own attribute): the cut took the anchor's tag, and left its text.
    ["an anchor's tag in a span a link runs on past, by a `\\]`", `[foo <a href="${H}">Tok6\\](${H}) Tok7](https://example.com)`, "Tok7"],
    ["the same, by a `](` in the tag's attribute", `[foo <a href="${H}" title="](${H})">Tok6](https://example.com)`, "Tok6"],
    ["the same, by a `](` in a code span", `[foo <a href="${H}">Tok6 \`](${H})\` Tok7](https://example.com)`, "Tok7"],
    // Round 4: after an escaped `\[`, no link holds the span, and its title's `[` opened the
    // hidden link the `]` two lines down closes: cut, that link's text stayed.
    ["a link's `[` in the title of a span no link holds", `\\[ t](${H} "[") Tok1\nTok2\nTok3](${H})`, "Tok1"],
    // Round 3: as round 2's, a line after the title.
    ["a placeholder read as a definition, its title over the lines after, a line after it", `[Rotation](${H}): see "\n[Signing\nkeys [v2]](${H}) "\ntail`, "Signing"],
  ])("%s", (_name, text, label, href = H) => {
    expect(shown(text, href), "a browser shows it as a hidden link's text").toContain(label);
    const out = redactLinks(text, from, site, nina);
    expect([...leaks(out, from, site, nina), ...labelsLeft(text, out, from, site, nina)]).toEqual([]);
    expect(out).not.toContain(label);
  });

  // Where one span of a pass would cross a block, the others still go in place: with every
  // cut that changed the blocks left to the sweep, it took their lines whole.
  const P = RESTRICTED;
  it.each([
    ["a link before it", `See [Rotation](${H}) first.\n\n\`\`\`\n[x\n\`\`\`\ny](${H})`, `See ${P} first.\n\n\`\`\`\n[x\n\`\`\`\n${P}`],
    ["an anchor before it", `See <a href="${H}">Rotation</a> first.\n\n\`\`\`html\n<a href="${H}">\n\`\`\`\n\nClose it with \`</a>\`.`, `See ${P} first.\n\n\`\`\`html\n${P}\n\`\`\`\n\nClose it with \`</a>\`.`],
  ])("cuts %s in place, beside one across a block", (_name, text, redacted) => {
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  // Cut in place before a `:` at a paragraph's start, the placeholder reads as a definition of its
  // own label, as it always has: it shows nothing, and the rest of the paragraph stays one.
  it.each([
    ["a term", `[Rotation](${H}): required`, `${P}: required`],
    ["a term, its paragraph going on", `[Rotation](${H}): required\nmore`, `${P}: required\nmore`],
    ["a term in a list item", `- [Rotation](${H}): required\n- [Deploys](https://example.com): optional`, `- ${P}: required\n- [Deploys](https://example.com): optional`],
  ])("cuts %s in place, its placeholder before a `:`", (_name, text, redacted) => {
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  // A link holding a tag is cut where CommonMark reads it from its `[`: its own `</a>` ends the tag's.
  it("cuts a link whose text holds a tag in place", () => {
    expect(redactLinks(`See [<kbd>Ctrl</kbd> keys](${H}) here, and [the angle one](<${H}>) too.`, from, site, nina)).toBe(`See ${P} here, and ${P} too.`);
  });

  it("cuts an anchor whose text holds a tag its `</a>` closes in place", () => {
    expect(redactLinks(`See <a href="${H}"><kbd>Ctrl</kbd> keys</a> here.`, from, site, nina)).toBe(`See ${P} here.`);
  });

  // A lone `\r` ends a line to CommonMark, so one line of the text can hold several blocks:
  // the blocks are read with each as `\n`, one block a line.
  it("reads a block's end at a lone carriage return", () => {
    const fence = "```\r[x\r```\ry](h)";
    expect(withinBlocks(fence, [[4, fence.length]])).toEqual([false]);
    expect(withinBlocks(fence.replace(/\r/g, "\n"), [[4, fence.length]])).toEqual([false]);
    // The cut takes the `</pre>` that ended the first block: what's left, to the last `</pre>`,
    // is one HTML block. On the text's one line, `last` was the last block before and after.
    const pre = "<pre>[x\r</pre> y](h)\r\rmid\r\r</pre>\r\rlast";
    const cut: [number, number, string][] = [[5, 20, P]];
    expect(pre.slice(5, 20)).toBe("[x\r</pre> y](h)");
    expect(cutKeepingReading(pre, cut)).toBeUndefined();
    expect(cutKeepingReading(pre.replace(/\r/g, "\n"), cut)).toBeUndefined();
    // A definition the placeholder reads as, its title over the lines after: one line of the text.
    const title = "[x](h): see \"\r[Signing\rkeys](h) \"";
    expect(cutKeepingReading(title, [[0, 6, P]])).toBeUndefined();
    expect(cutKeepingReading(title.replace(/\r/g, "\n"), [[0, 6, P]])).toBeUndefined();
    // And one that keeps them is cut.
    expect(cutKeepingReading("a\r[x](h) b\r\rc", [[2, 8, P]])).toBe(`a\r${P} b\r\rc`);
  });
});

describe("link redaction: the sweep ends an anchor no sooner than a browser does", () => {
  // Each a hidden anchor or link the sweep read as ending sooner than a browser ends it, so its
  // text below (`Tok7`) stayed: at a `</a>` that closes nothing, past a raw-text element left
  // open, and in a reference holding an `<object>`. Found in review of PR 113, on main too. A
  // route, as above: the sweep's path reading takes the lines above by the words it reads back.
  const site = makeRepo({
    ...INDEX,
    "knowledge/runbooks/deploy-legacy.md": page({ id: "deploy-legacy", title: "Deploy legacy" }),
    "knowledge/sec/x.md": page({ id: "x", title: "X", owner_team: "security", acl: "security", slug: "/runbooks/hidden-route" }),
  });
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/runbooks/deploy-legacy.md";
  // The text of the hidden links a browser shows: commonmark.js's HTML, as domino builds it.
  const shown = (text: string) =>
    Array.from(createDocument(new HtmlRenderer().render(new Parser().parse(text))).querySelectorAll('a[href="hidden-route"]'))
      .map((a) => a.textContent)
      .join(" ");
  const H = "hidden-route";
  it.each([
    // A `</a>` CommonMark writes as text, or a browser reads as no end tag of an anchor's: the
    // anchor goes on, into the block quote's paragraph, where its `</a>` is.
    ["an anchor to a `</a>` in a code span", `1. <a href="${H}">Tok6 \`</a>\`\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in a comment", `1. <a href="${H}">Tok6 <!-- </a> -->\n    >\nTok7</a>`],
    ["an anchor to an escaped `</a>`", `1. <a href="${H}">Tok6 \\</a>\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in a value", `1. <a href="${H}">Tok6 <span title="</a>">\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in an image's destination", `1. <a href="${H}">Tok6 ![x](</a>)\n    >\nTok7</a>`],
    // Its alt text renders no tag.
    ["an anchor to a `</a>` in an image's description", `1. <a href="${H}">Tok6 ![</a>](y)\n    >\nTok7</a>`],
    ["an anchor to a `</a>` a no-break space ends", `1. <a href="${H}">Tok6 </a\u00a0>\n    >\nTok7</a>`],
    ["the same in an HTML block", `<div>\n<a href="${H}">Tok6 </a\u00a0>\n\nTok7</a>\n</div>`],
    // Review: an anchor that renders no element ends nothing either: an escaped one, or one in an
    // image's description.
    ["an anchor past an escaped anchor", `1. <a href="${H}">Tok6 \\<a href="https://example.com">\n    >\nTok7</a>`],
    ["an anchor past an anchor in an image's description", `1. <a href="${H}">Tok6 ![<a href="https://example.com">](y)\n    >\nTok7</a>`],
    // Review: nor a `</a>` in a reference image's label, a description too, or its label (a token
    // there dissolved the image, and so does the first pass taking its definition).
    ["an anchor to a `</a>` in a reference image's label", `1. <a href="${H}">Tok6 ![r</a>]\n    >\nTok7</a>\n\n[r</a>]: https://example.com/y`],
    ["an anchor to a `</a>` in a full reference image's label", `1. <a href="${H}">Tok6 ![x][r</a>]\n    >\nTok7</a>\n\n[r</a>]: https://example.com/y`],
    ["an anchor to a `</a>` in the label of a reference image to the hidden page", `1. <a href="${H}">Tok6 ![r</a>]\n    >\nTok7</a>\n\n[r</a>]: ${H}`],
    ["the same, a full reference", `1. <a href="${H}">Tok6 ![x][r</a>]\n    >\nTok7</a>\n\n[r</a>]: ${H}`],
    // Review, round 2: one CommonMark's parse puts in an image, its brackets paired otherwise (a
    // `]` in code); a pointy destination holding a space (a token before its `<` dissolved it);
    // and an anchor whose only `</a>` the stricter reading counts out renders after all (`![x`
    // with no definition is no image): read to the last that may.
    ["an anchor to a `</a>` in an image's description holding a `]` in code", `<a href="${H}">Tok6 ![\`]\` </a>](y)\nTok7</a>`],
    ["an anchor to a `</a>` in a pointy destination holding a space", `<a href="${H}">Tok6 ![x](</a >)\nTok7</a>`],
    // (A definition's line is no paragraph's: its `</a >` is never read as a tag at all.)
    ["an anchor to a `</a>` a definition's pointy destination holds", `<a href="${H}">Tok6\n\n[r]: </a >\n\nTok7</a>`],
    ["an anchor past an anchor in a pointy destination", `1. <a href="${H}">Tok6 ![x](<a href="https://example.com">)\n    >\nTok7</a>`],
    ["an anchor holding an `<xmp>` whose end tag is a pointy destination", `<a href="${H}">Tok6<xmp>![x](</xmp >)</a>\nTok7`],
    ["an anchor to a `</a>` in brackets that pair as no image", `<a href="${H}">Tok6 \`</a>\`\nTok7 ![x</a>]`],
    // Review, round 3: an anchor an image's description holds renders where a `"` in an earlier tag
    // ends the `alt` value; its `</a>` in the image's destination, or title, closes nothing.
    ["an anchor in an image's alt text a quote ends, to a `</a>` in its destination", `![<span title="q"><a href="${H}">Tok6 ](</a>)\nTok7 </a>`],
    ["an anchor in an image's alt text a quote ends, to a `</a>` in its title", `![<span title="q"><a href="${H}">Tok6 ](y "</a>")\nTok7 </a>`],
    // Review, round 4: a start in a tag's value, which an image's alt text a quote ends lets render,
    // keeps the anchor open: read as written, by the pass in place and the unplaced reference too.
    ["an anchor holding an image whose alt text a quote ends, an `<object>` in a value", `<a href="${H}">Tok6 ![x<span title='" ><object x'>](https://example.com/y)</a>\n\nTok7`],
    ["the same with an `<xmp>`", `<a href="${H}">Tok6 ![x<span title='" ><xmp x'>](https://example.com/y)</a>\n\nTok7`],
    ["a link holding an image whose alt text a quote ends, an `<object>` in a value", `[Tok6 ![x<span title='" ><object x'>](https://example.com/y)](${H})\n\nTok7`],
    ["a reference holding the same, its text unplaced", `[Tok6 ![x<span title='" ><object x'>](https://example.com/y)][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${H}`],
    // Review, round 8: a browser ends a processing instruction or CDATA at its first `>`, so a
    // `<!--` past it opens a comment; an anchor there renders. And an anchor whose tag runs over
    // lines, its `>` and `</a>` in code (taken already: its probe asks it).
    ["an anchor holding a comment a processing instruction lets open", `<a href="${H}">Tok6 <? > <!-- ?> </a>\n\n<b title="-->">Tok7</b>`],
    ["an anchor holding a comment CDATA lets open", `<a href="${H}">Tok6 <![CDATA[ > <!-- ]]> </a>\n\n<b title="-->">Tok7</b>`],
    // (Its line in a paragraph: one starting `<?` is an HTML block's, which is read as a browser
    // reads it already.) Review, round 9: an anchor CDATA lets render, likewise; and a value an
    // image's alt text a quote ends may run past the image, so no `</a>` after it is sure.
    ["an anchor in a processing instruction past its first `>`", `x <? > <a href="${H}">Tok6 ?> <q>q</q>\nTok7</a>`],
    ["an anchor in CDATA past its first `>`", `x <![CDATA[ > <a href="${H}">Tok6 ]]> <q>q</q>\nTok7</a>`],
    ["an anchor past an image whose alt text a quote ends, a value it opens running past it", `<a href="${H}">Tok6 ![<i title=" y='">](https://example.com/z) </a> ' <b>Tok7</b>`],
    ["the same, the anchor's own `</a>` in the next block", `<a href="${H}">Tok6 ![<i title=" y='">](https://example.com/z) </a> '\n\nTok7</a>`],
    // Review, round 10: where nothing in a paragraph is asked, the same image; and a browser ends a
    // comment at a `--!>` before its `-->`, an anchor after it rendering.
    ["the same, its `</a>`s in HTML blocks", `<div>\n<a href="${H}">Tok6\n</div>\n\n![<i title=" y='">](https://example.com/z)\n\n<div>\n</a> '>\nTok7\n</a>\n</div>`],
    ["an anchor in a comment past a `--!>`", `x <!-- --!> <a href="${H}">Tok6 --> <q>q</q>\nTok7</a>`],
    ["an anchor whose tag runs over lines, its `>` and `</a>` in a fence", `<div>\n<a href="${H}"\n\n\`\`\`\n>Tok6 </a>\n\`\`\`\n\nTok7</a>`],
    ["the same in an indented code block", `<div>\n<a href="${H}"\n\n    >Tok6 </a>\n\nTok7</a>`],
    // Review, round 7: a token can change what CommonMark reads, here making a failed definition
    // one, or dissolving a reference's label (so an inline link forms), either way a title over
    // the anchor (the label case was on main too, by the anchor's own token); an anchor in a value
    // an HTML block leaves open, and `<a` and a no-break space, render no anchor to end it.
    ["an anchor in a failed definition's title, a token there would make", `[r]: </a "<a href='${H}'>Tok6 <q>x</q>"\nTok7</a>`],
    ["an anchor in a link's title, a token in a label would make", `[x][</a>](y "<a href='${H}'>Tok6 <q>x</q>")\nTok7</a>\n\n[</a>]: https://example.com/z`],
    ["the same, an anchor's token in the label", `[x][<a href="https://example.com/z">](y "<a href='${H}'>Tok6 <q>x</q>")\nTok7</a>\n\n[<a href="https://example.com/z">]: https://example.com/w`],
    ["an anchor past an anchor in a value an HTML block leaves open", `<div>\n<a href="${H}">Tok6 <span @x title='\n\n<a href="https://example.com">\n\n<div>'>\nTok7</a>`],
    ["an anchor past `<a` and a no-break space", `<div>\n<a href="${H}">Tok6 <a\u00a0>\n\nTok7</a>\n</div>`],
    // Review, round 6: a token right after `](` made a link (`[x](N</a "…")`), its title over the
    // anchor, which then read as none; a `</a>` an image's alt lets render may be the one that
    // ends it; an HTML block's value left open holds the `</a>` in the next block; and a
    // definition, its next line in its paragraph.
    ["an anchor in what a token would make a link's title", `[x](</a "<a href='${H}'>Tok6 <q>x</q>")\nTok7</a>`],
    ["an anchor whose `</a>` an image's alt text a quote ends lets render", `<a href="${H}">Tok6 \`</a>\`\nTok7\n![x<span title='" ></a> '>](https://example.com/y)`],
    ["an anchor to a `</a>` in a value an HTML block leaves open", `<div>\n<a href="${H}">Tok6 <span title="\n\n</a>\n\n<div>"> Tok7</a>`],
    ["an anchor to a `</a>` a definition's pointy destination holds, the paragraph going on", `<a href="${H}">Tok6\n\n[r]: </a >\nTok7</a>`],
    // Review, round 5: a comment ends where its `-->` reaches the browser raw: one in a paragraph's
    // text is `--&gt;`. A pointy destination after a block quote's markers. And a comment's start
    // in a tag's value, which an image's alt text a quote ends lets render.
    ["an anchor holding a comment an HTML block leaves open, past a `-->` as text", `<div>\n<a href="${H}">Tok6 <!--\n\nx --> </a>\n\n<b title="-->">Tok7</b>\n</div>`],
    ["an anchor to a `</a>` in a pointy destination on a block quote's next line", `> <a href="${H}">Tok6 ![x](\n> </a >)\n> Tok7</a>`],
    ["an anchor holding an image whose alt text a quote ends, a comment's start in a value", `<a href="${H}">Tok6 ![x<span title='" ><!-- '>](https://example.com/y)</a>\n\n<b title="-->">Tok7</b>`],
    ["a link holding the same", `[Tok6 ![x<span title='" ><!-- '>](https://example.com/y)](${H})\n\n<b title="-->">Tok7</b>`],
    ["a reference holding the same, its text unplaced", `[Tok6 ![x<span title='" ><!-- '>](https://example.com/y)][ref] <![CDATA[ref]]>\n\n<b title="-->">Tok7</b>\n\n[ref]: ${H}`],
    // Review, round 4: a comment an HTML block leaves open runs on through the blocks after it.
    ["an anchor holding a comment an HTML block leaves open", `<div>\n<a href="${H}">Tok6 <!--\n\nx </a>\n\n<b title="-->">Tok7</b>\n</div>`],
    // A lone `\r` ends a line to CommonMark: past a blank one, the `</a>` is an indented code
    // block's. (The sweep reads each as `\n`, so the `</a>` is on a line of its own.)
    ["an anchor to a `</a>` in code past a lone carriage return", `<a href="${H}">Tok6\r\r    </a>\r\rx\nTok7</a>`],
    // On one line, the pass in place cut to the `</a>` in code, and left the rest of the line.
    ["an anchor to a `</a>` in a code span, its own on the line", `<a href="${H}">Tok6 \`</a>\` Tok7</a>`],
    // A raw-text element left open holds the `</a>` after it as its text, and the rest of the page.
    ["an anchor holding an `<xmp>`", `<a href="${H}">Tok6<xmp></a>\nTok7`],
    ["an anchor holding a `<textarea>`", `<a href="${H}">Tok6<textarea></a>\nTok7`],
    ["an anchor holding a `<plaintext>`", `<a href="${H}">Tok6<plaintext></a>\nTok7`],
    ["a link holding an `<xmp>`", `[Tok6<xmp>](${H})\n\nTok7`],
    ["a link holding a `<textarea>`", `[Tok6<textarea>](${H})\n\nTok7`],
    ["a link holding a `<plaintext>`", `[Tok6<plaintext>](${H})\n\nTok7`],
    // Its end tag past the anchor's `</a>`: the anchor's text runs on to it, and past it.
    ["an anchor holding a `<textarea>` closed in the next block", `<a href="${H}">Tok6<textarea></a>\n\nTok7\n</textarea> more`],
    // Its end tag in its own value ends nothing. (Pinned twice: that end tag, in a tag's span,
    // doesn't render either.)
    ["an anchor holding an `<xmp>` whose value names its end tag", `<a href="${H}">Tok6<xmp title="</xmp>"></a>\nTok7`],
    // One in the value of another holds its end tag. (Pinned twice: the end tag is looked for past
    // the whole opening tag, and in the value it renders none.)
    ["a link holding an `<xmp>` whose value holds one closed", `[Tok6<xmp title="<xmp></xmp>">](${H})\n\nTok7`],
    // Review: an end tag CommonMark writes as text ends nothing: `</xmp x>` in a paragraph, or one
    // in code. And in a script's escaped text (past a `<!--`), the first ends nothing.
    ["an anchor holding an `<xmp>` whose end tag CommonMark writes as text", `<a href="${H}">Tok6<xmp></xmp x></a>\nTok7`],
    ["an anchor holding an `<xmp>` whose end tag is in code", `<a href="${H}">Tok6<xmp>\`</xmp>\`</a>\nTok7`],
    ["a link holding an `<xmp>` whose end tag is in code", `[Tok6<xmp>\`</xmp>\`](${H})\n\nTok7`],
    // (Pinned twice: in a paragraph, CommonMark reads `<!--…-->` as a comment, whose end tag
    // renders none. The next two pin the `<!--` rule.)
    ["an anchor holding a `<script>` whose first end tag is in its escaped text", `<a href="${H}">Tok6<script><!--<script></script>--></a>\n</script>Tok7`],
    // Review, round 3: its `<!--` in a value, where CommonMark reads no comment.
    ["an anchor holding a `<script>` whose first end tag is in its escaped text, past a `<!--` in a value", `<a href="${H}">Tok6<script><b title="<!--"><b title="<script>"></script></a>\n</script>Tok7`],
    // In an HTML block, where it renders as written: past a `<!--`, its first end tag may end nothing.
    ["the same in an HTML block", `<div>\n<a href="${H}">Tok6<script><!--<script></script>--></a>\n</script>\n\nTok7\n</div>`],
    // One left open, though a later one (of another name) is closed: not the last alone.
    ["a link holding an `<xmp>` left open before a `<textarea>` closed", `[Tok6<xmp></xmp x><textarea></textarea>](${H})\n\nTok7`],
    // A no-break space after its name ends no raw text, as HTML reads spaces.
    ["an anchor holding an `<xmp>` whose end tag a no-break space follows", `<a href="${H}">Tok6<xmp></xmp\u00a0></a>\nTok7`],
    // One CommonMark reads as no tag, a browser in an HTML block does: its end tag looked for past
    // its name was in its value. (Pinned twice: that end tag, in the browser's tag, doesn't render.)
    ["an anchor holding an `<xmp>` only a browser reads, in an HTML block", `<div>\n<a href="${H}">Tok6<xmp x="</xmp>"y></a>\n\nTok7\n</div>`],
    // A reference's `</a>` is at its text's `]`, as an inline link's.
    ["a reference holding an `<object>`, the next block after", `[Tok6<object>][ref]\n\nTok7\n\n[ref]: ${H}`],
    ["a reference holding an `<xmp>`, the next block after", `[Tok6<xmp>][ref]\n\nTok7\n\n[ref]: ${H}`],
    ["a shortcut reference holding an `<object>`, the next block after", `[Tok6<object>]\n\nTok7\n\n[Tok6<object>]: ${H}`],
    // Its label isn't rendered: an end tag there closes nothing. (Pinned twice: in brackets after
    // `]`, that end tag doesn't render either.)
    ["a reference holding an `<xmp>` whose label holds its end tag", `[Tok6<xmp>][r</xmp>]\n\nTok7\n\n[r</xmp>]: ${H}`],
    // Its text unplaced (a token before CDATA's `[` changed the reading, so it takes its block):
    // to the end all the same.
    ["a reference holding an `<object>`, its text unplaced", `[Tok6<object>][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${H}`],
    ["a reference holding an `<xmp>`, its text unplaced", `[Tok6<xmp>][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${H}`],
    // Review, round 2: commonmark.js writes an image's tags raw into its `alt="…"`, so a `"` in one
    // ends the value, and an `<object>` after it is real: the image's holder is kept open.
    ["a reference holding an image whose alt text a quote ends, then an `<object>`, its text unplaced", `[Tok6 ![x<span title="a"><object>](https://example.com/y)][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${H}`],
    // Known gaps PR 114 listed, on main too. The adoption agency moves an anchor past at most
    // eight elements a `</a>` can't close (`<div>`, say) and leaves it open: in an HTML block, or
    // a heading, which a `<div>` doesn't close. (The spec stops at eight. Domino, past its eighth
    // step, falls through to "any other end tag", which pops the anchor when it's the current
    // node: in an HTML block it shows the text after only from nine. In a heading it shows it
    // from eight all the same: the popped anchor stays in its list of formatting elements, and
    // the next paragraph's text rebuilds it.)
    ["an anchor holding nine elements its `</a>` can't reach past", `<div>\n<a href="${H}">Tok6${"<div>".repeat(9)}</a>\n\nTok7`],
    ["the same, nine of different names", `<div>\n<a href="${H}">Tok6<section><article><aside><nav><ul><li><dl><dd><div></a>\n\nTok7`],
    ["a link in a heading holding eight", `## [Tok6${"<div>".repeat(8)}](${H})\nTok7`],
    // Each end tag ends its element only where nothing it's looked for past stands between: `</li>`
    // not past a `<ul>`, `</div>` not past a `<table>`.
    ["an anchor holding nine elements, a `</li>` not reaching past a `<ul>`", `<div>\n<a href="${H}">Tok6<li><ul>${"<div>".repeat(7)}</li></a>\n\nTok7`],
    // `</form>` takes its form out of the stack, leaving what it holds open.
    ["an anchor holding nine elements in a form closed", `<div>\n<a href="${H}">Tok6<form>${"<div>".repeat(9)}</form></a>\n\nTok7`],
    // Review, round 1: an end tag ends only the last element still open. One further down a browser
    // may have closed already (a `<div>` closes a `<p>`, a `<dd>` a `<dt>`) or never opened (an
    // escaped `\<p>`): it ends nothing, and the elements above it stay.
    ["an anchor holding nine elements, a `</p>` whose `<p>` a `<div>` closed", `<div>\n<a href="${H}">Tok6<p>${"<div>".repeat(9)}</p></a>\n\nTok7`],
    ["an anchor holding nine elements, a `</dt>` whose `<dt>` a `<dd>` closed", `<div>\n<a href="${H}">Tok6<dl><dt><dd>${"<div>".repeat(7)}</dt></a>\n\nTok7`],
    ["a link in a heading holding nine elements, a `</p>` whose `<p>` is escaped", `## [Tok6\\<p>${"<div>".repeat(9)}</p>](${H})\nTok7`],
    // A reference's text too, placed or not (a token before CDATA's `[` changes the reading).
    ["a reference holding a `<table>`", `[Tok6<table>][ref]\n\nTok7\n\n[ref]: ${H}`],
    ["a reference in a heading holding eight elements", `## [Tok6${"<div>".repeat(8)}][ref]\nTok7\n\n[ref]: ${H}`],
    ["a reference holding a `<table>`, its text unplaced", `[Tok6<table>][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${H}`],
    ["a reference in a heading holding eight elements, its text unplaced", `## [Tok6${"<div>".repeat(8)}][ref] <![CDATA[ref]]>\nTok7\n\n[ref]: ${H}`],
    // Past an image whose alt text a quote ends, a value it opens may run on to a quote anywhere:
    // over a link that would end an anchor, over its `</a>`, over a link's own `</a>`, and over
    // an anchor two values deep, which then renders. And a value an HTML block leaves open holds
    // a link's start.
    ["an anchor past a link a value an image's alt opens holds", `<a href="${H}">Tok6 ![<b c='" x='>](https://example.com/y)\n[Tok7 z](https://example.com/') More </a>`],
    ["an anchor whose `</a>` a value an image's alt opens holds", `<a href="${H}">Tok6 ![<b c='" x='>](https://example.com/y) </a> '<b>\nTok7`],
    ["a link whose `</a>` a value an image's alt opens holds", `[Tok6 ![<b c='" x='>](https://example.com/y)](${H}) more ' x>\n\nTok7`],
    ["an anchor two values deep, after an image whose alt text a quote ends", `![<b c='" x='>](https://example.com/y) <span title="<i title='><a href=${H}>'>">Tok6\nTok7`],
    ["an anchor past a link in a value an HTML block leaves open", `<a href="${H}">Tok6\n\n<div>\n<span title="\n\n[Tok7 x](https://example.com) More </a>`],
    // Review, round 2: the last `</a>` that may render must render at all: not one in a tag's span,
    // read across blocks too, nor one escaped in a paragraph's text. Nor does an end tag in a value
    // an HTML block leaves open end an element. And a reference holding an image whose alt a quote
    // ends runs on, placed or not.
    ["an anchor whose only `</a>` is in a value", `<a href="${H}">Tok6 <span title="</a>">\n\nTok7`],
    ["an anchor whose only `</a>` is in a value an HTML block leaves open", `<a href="${H}">Tok6\n\n<div><span title="\n\nx </a>\n\n<div>">\n\nTok7`],
    ["an anchor whose only `</a>` is escaped", `<a href="${H}">Tok6 \\</a>\n\nTok7`],
    ["an anchor holding nine elements, two `</div>`s in a value an HTML block leaves open", `<div>\n<a href="${H}">Tok6${"<div>".repeat(9)}<span title="\n\n</div></div>"></a>\n\nTok7`],
    ["an anchor holding a `<table>`, its `</table>` in a value an HTML block leaves open", `<div>\n<a href="${H}">Tok6<table><span title="\n\n</table>"></a>\n\nTok7`],
    ["a reference whose `</a>` a value an image's alt opens holds", `[Tok6 ![<b c='" x='>](https://example.com/y)][ref] more ' x>\n\nTok7\n\n[ref]: ${H}`],
    ["the same, its text unplaced", `[Tok6 ![<b c='" x='>](https://example.com/y)][ref] <![CDATA[ref]]> more ' x>\n\nTok7\n\n[ref]: ${H}`],
    // Review, round 3: a start past a processing instruction's or CDATA's first `>` renders; a
    // cell's marker hides an anchor from a link or `</a>` after it; and what a comment or the like
    // an HTML block leaves open holds is no tag: an end tag, a `</a>` or an anchor.
    ["a link in a heading holding a `<table>` past a processing instruction's `>`", `## [Tok6<? x><table> ?>](${H})\nTok7`],
    ["the same with eight elements", `## [Tok6<? x>${"<div>".repeat(8)} ?>](${H})\nTok7`],
    ["the same past CDATA's `>`", `## [Tok6<![CDATA[ x><table> ]]>](${H})\nTok7`],
    ["the same in a reference", `## [Tok6<? x><table> ?>][ref]\nTok7\n\n[ref]: ${H}`],
    ["an anchor before a cell, to a link in it", `<table><a href="${H}">Tok6<td>\n\nUse \`x\` [y](https://example.com)\n\n</td></table>\n\nTok7 </a>`],
    ["an anchor before a cell, to a `</a>` in it", `<table><a href="${H}">Tok6<td></a></td></table>\n\nTok7`],
    ["an anchor holding a `<table>`, its `</table>` in a comment an HTML block leaves open", `<div>\n<a href="${H}">Tok6<table><!--\n\n</table>--></a>\n\nTok7`],
    ["an anchor holding nine elements, two `</div>`s in a comment an HTML block leaves open", `<div>\n<a href="${H}">Tok6${"<div>".repeat(9)}<!--\n\n</div></div>--></a>\n\nTok7`],
    ["an anchor never closed, past an anchor a processing instruction an HTML block leaves open holds", `<div>\n<a href="${H}">Tok6<?\n\n<a href="https://example.com">\n\nTok7`],
    ["an anchor whose only `</a>` a processing instruction an HTML block leaves open holds", `<div>\n<a href="${H}">Tok6<?\n\n</a>\n\nTok7`],
    // Review, round 4: the renderer's own blocks count past an HTML block's anchor; in `<svg>` an
    // anchor ends at no link or anchor; an image's pointy destination is no `</a>`; an unplaced
    // reference counts cells; `<!-x` and `</1` open bogus comments too.
    ["an anchor in an HTML block, its `</a>` in eight block quotes", `<div>\n<a href="${H}">Tok6\n\n> > > > > > > > x </a>\n\nTok7`],
    ["an anchor in an HTML block, its `</a>` in lists nested four deep", `<div>\n<a href="${H}">Tok6\n\n- - - - x </a>\n\nTok7`],
    ["an anchor in `<svg>`, past a link", `Use <svg><a href="${H}"><text>Tok6\n[x](https://example.com)\nTok7</text></a></svg>`],
    ["an anchor whose only `</a>` is an image's pointy destination", `<a href="${H}">Tok6\n\n![x](</a>)\n\nTok7`],
    ["a reference holding a cell, its text unplaced", `<table>\n\n[Tok6<td>][ref] <![CDATA[ref]]>\n\n</table>\n\nTok7\n\n[ref]: ${H}`],
    ["an anchor whose only `</a>` a bogus comment `<!-x` an HTML block leaves open holds", `<div>\n<a href="${H}">Tok6 <!-x\n\n</a>\n\nTok7`],
    ["the same with `</1`", `<div>\n<a href="${H}">Tok6 </1\n\n</a>\n\nTok7`],
    // Review, round 5: with no `</a>` that surely closes it, an anchor is never closed. Read to the
    // last that only may (an image's alt `</a>`, then an escaped one, or in a definition a token
    // would make), the text after that stayed. A container holding the page's own tags keeps the
    // renderer's open; and an `<svg>` in an HTML block before keeps the anchor foreign.
    ["an anchor to a `</a>` in an image's alt, then an escaped one", `<a href="${H}">Tok6 ![x</a>](https://example.com/y)\nTok7 \\</a>`],
    ["an anchor to a `</a>` in an image's alt, then one in a pointy destination", `<a href="${H}">Tok6 ![x</a>](https://example.com/y)\nTok7 ![z](</a>)`],
    ["an anchor whose only `</a>` is in an image's alt", `<a href="${H}">Tok6 ![x</a>](https://example.com/y)\n\nTok7`],
    ["an anchor to a `</a>` in code, then one a token would make a definition's", `<a href="${H}">Tok6 \`</a>\`\n\n[r]: </a "x"\n\nTok7`],
    ["an anchor in an HTML block, past lists holding the page's `<ul>`s", `<div>\n<a href="${H}">Tok6\n\n- <ul>\n\n* <ul>\n\n- <ul>\n\n* <ul>\n\nx </a>\n\nTok7`],
    ["an anchor in `<svg>` opened an HTML block before", `<svg>\n\n<a href="${H}">\n<text>Tok6</text>\n\n<a href="https://example.com">\n</a>\n<text>Tok7</text>`],
    // Review, round 6: an anchor in a paragraph can outlive its `</p>` (a `<div>` before it closed
    // the `<p>`, a `<button>` after it stands in the way): the renderer's blocks count for it too.
    ["an anchor after a `<div>` in its paragraph, to a link in eight block quotes", `x <div><a href="${H}">Tok6\n\n> > > > > > > > \`c\` [y](https://example.com)\nTok7\n\nMore </a>`],
    ["an anchor after a `<div>` in its paragraph, its `</a>` in eight block quotes", `x <div><a href="${H}">Tok6\n\n> > > > > > > > y </a>\n\nTok7`],
    ["an anchor before a `<button>` in its paragraph, its `</a>` in eight block quotes", `<a href="${H}">Tok6 <button>\n\n> > > > > > > > y </a>\n\nTok7`],
    // Review, round 7: what ends an anchor is read where it stands, not where its text ends (read
    // back past blank lines and a quote's markers: `ownBlocks`); an `<svg>` anywhere before,
    // unclosed, keeps it foreign (`inForeign`); and a tight list's paragraph writes no `<p>` to end
    // a bogus comment (`opensWithTag`). (Its unsure links, which once ended these, end none now.)
    ["an anchor in an HTML block, to a link in eight block quotes past a blank line", `<div>\n<a href="${H}">Tok6\n\n> > > > > > > > [y](https://example.com)\nTok7\n\nMore </a>`],
    ["an anchor in an HTML block, to an unsure link in eight block quotes on the next line", `<!-- --> <a href="${H}">Tok6 \`\n> > > > > > > > [y](https://example.com)\nTok7\n\nMore </a>`],
    ["the same in five tight lists", `<!-- --> <a href="${H}">Tok6 \`\n- * - * -\n          [y](https://example.com)\nTok7\n\nMore </a>`],
    ["an anchor in `<svg>` an earlier block of its tight list item opens, to an unsure link", `- <!-- --> <svg>\n  <a href="${H}"><text>Tok6 \`\n  [y](https://example.com)\n  Tok7</text></a>`],
    ["the same, to an anchor", `- <!-- --> <svg>\n  <a href="${H}"><text>Tok6\n  <a href="https://example.com">y</a>\n  Tok7</text></a>`],
    ["an anchor whose only `</a>` a processing instruction runs on to through a tight list's paragraph", `- <!-- --> <a href="${H}">Tok6 <?\n  x </a>\n  Tok7`],
    // Review, round 8: a page's `</li>` closes the renderer's `<li>` above its own; a paragraph
    // holding a `<button>` keeps its `<p>`; a `</math>`, an escaped `\\</svg>` or one in a value
    // closes no `<svg>`; and past a breakout, a refresh's `content` and a `srcdoc` are read.
    ["an anchor in an HTML block, past list items whose `</li>` closes the renderer's", `<div>\n<a href="${H}">Tok6\n\n${"<ul><li>\n\n- x </li>\n\n".repeat(4)}y </a>\n\nTok7`],
    ["an anchor in an HTML block, past a paragraph holding a `<button>`, its `</a>` in five block quotes", `<div>\n<a href="${H}">Tok6\n\nx <button>\n\n> > > > > y </a>\n\nTok7`],
    ["an anchor in `<svg>` past a `</math>`", `Use <svg></math><a href="${H}"><text>Tok6\n<a href="https://example.com">y</a>\nTok7</text></a></svg>`],
    ["an anchor in `<svg>` past an escaped `\\</svg>`", `Use <svg>\\</svg><a href="${H}"><text>Tok6\n<a href="https://example.com">y</a>\nTok7</text></a></svg>`],
    ["an anchor in `<svg>` past a `</svg>` in a value", `Use <svg><text title="</svg>"><a href="${H}">Tok6\n<a href="https://example.com">y</a>\nTok7</a></text></svg>`],
    // A `<table>` in it puts its `</a>` out of scope: in an HTML block, or a heading, which a
    // `<table>` doesn't close (in a paragraph, quirks mode only).
    ["an anchor holding a `<table>`", `<div>\n<a href="${H}">Tok6<table></a>\n\nTok7\n</div>`],
    ["an anchor holding a `<table>` a `</div>` can't close", `<div>\n<a href="${H}">Tok6<div><table></div></a>\n\nTok7`],
    ["a link in a heading holding a `<table>`", `## [Tok6<table>](${H})\nTok7`],
    // (In quirks mode, as commonmark.js's HTML parses alone, a paragraph's `<table>` closes no `<p>`.)
    ["a link holding a `<table>`, read in quirks mode", `[Tok6<table>](${H})\n\nTok7`],
    ["an anchor holding a `<table>` in another's cell, the inner closed", `<div>\n<a href="${H}">Tok6<table><tr><td><table></table></a>\n\nTok7`],
    // An anchor never closed: a browser links the rest of the page, up to the next link or anchor
    // that renders. So does one whose `</a>`s may none of them render.
    ["an anchor never closed", `<a href="${H}">\nSecret\n\nTok7 Public instructions.`],
    ["an anchor whose only `</a>` is in code", `<a href="${H}">Tok6 \`</a>\`\n\nTok7`],
    ["an anchor never closed, past a link in code", `<a href="${H}">Tok6\n\n\`[x](y)\` Tok7`],
    ["an anchor never closed, past an escaped anchor", `<a href="${H}">Tok6\n\n\\<a href="https://example.com"> Tok7`],
    ["an anchor never closed, right after `](`", `[x](<a href="${H}">Tok6\n\nTok7`],
    // An escaped `\<a` in raw HTML is a `\` and a tag: a comment a browser ends at `--!>`.
    ["an anchor never closed, after a `\\` in a comment a browser ends", `x <!-- --!> \\<a href="${H}">Tok6 -->\n\nTok7`],
    // A link that renders no `<a>` doesn't end one: a `[x](…)` that is no link, an autolink in
    // code, a link in an image's description (its alt text).
    ["an anchor past a link that is none", `1. <a href="${H}">Tok6 [x](y z w)\n    >\nTok7</a>`],
    ["an anchor past an autolink in code", `<a href="${H}">Tok6 \`</a>\` \`<https://example.com>\`\nTok7</a>`],
    ["an anchor past a link in an image's description", `1. <a href="${H}">Tok6 ![[x](y)](z)\n    >\nTok7</a>`],
    // A tag in another tag's value renders where an image's alt text a quote ends: its URL is read,
    // and an anchor's text to its end.
    ["an anchor in a value an image's alt text a quote ends", `![x<span title='" ><a href="${H}">'>](https://example.com/y) <q>q</q>\nTok7</a>`],
  ])("%s", (_name, text) => {
    expect(shown(text), "a browser shows it as a hidden link's text").toContain("Tok7");
    const out = redactLinks(text, from, site, nina);
    expect([...leaks(out, from, site, nina), ...labelsLeft(text, out, from, site, nina)]).toEqual([]);
    expect(out).not.toContain("Tok7");
  });

  // Review, round 4: past an image whose alt text a quote breaks, an anchor two values deep has its
  // title on the line before its URL: its lines go from the breakout's.
  it("takes the title of an anchor two values deep, past a breakout, on the line before its URL", () => {
    const text = `![<b c='" x='>](https://example.com/y) <span title="<i title='><a title=Tok7\nhref=${H}>'>">Tok6`;
    const titles = Array.from(createDocument(new HtmlRenderer().render(new Parser().parse(text))).querySelectorAll(`a[href="${H}"]`)).map((a) => a.getAttribute("title"));
    expect(titles, "a browser reads it as a hidden link's title").toContain("Tok7");
    expect(redactLinks(text, from, site, nina)).not.toContain("Tok7");
  });

  // Review, round 8: past a breakout, a `<meta>` refresh two values deep renders, and an `<iframe>`'s
  // `srcdoc`, decoded, holds a link: each is read, its hidden page's lines gone.
  it.each([
    ["a refresh's `content`", `![<b c='" x='>](https://example.com/y) <span title="<i title='><meta http-equiv=refresh content=0;url=${H}>'>">x`],
    ["a `srcdoc`, its link's `href` encoded", `![<b c='" x='>](https://example.com/y) <span title="<i title='><iframe srcdoc='<a hr&#101;f=${H}>Tok6</a>'>">x`],
  ])("past a breakout, reads %s two values deep", (_name, text) => {
    expect(redactLinks(text, from, site, nina)).not.toContain(H);
  });

  // Where it's closed before the `</a>`, the anchor ends there, as a browser ends it.
  it.each([
    ["an `<xmp>` closed in an anchor", `<a href="${H}">Tok6<xmp>x</xmp></a>\nKept.`, `${RESTRICTED}\nKept.`],
    ["an `<xmp>` closed in a link", `[Tok6<xmp>x</xmp>](${H})\n\nKept.`, `${RESTRICTED}\n\nKept.`],
    ["an anchor past a `</a>` in code, to its own", `<a href="${H}">Tok6\n\`</a>\`\nTok7</a>\nKept.`, `${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\nKept.`],
    ["a reference holding a phrasing tag, its text unplaced", `[Tok6<kbd>x</kbd>][ref] <![CDATA[ref]]>\n\nKept.\n\n[ref]: ${H}`, `${RESTRICTED}\n\nKept.\n\n`],
    // An escaped `\<a` gets no token, which would change the render, and with it read every `</a>`
    // as one that may not end anything: the anchor below ends at its own.
    ["an anchor past an escaped one, its own `</a>` on its next line", `\\<a href="https://x.example/"> y\n\n<a href="${H}">Tok6 <q>q</q>\nTok7</a> z\nKept.\n\nMore </a>`, `\\<a href="https://x.example/"> y\n\n${RESTRICTED}\n${RESTRICTED}\nKept.\n\nMore </a>`],
    // Nor does a pointy destination's `<` get a token, which may make or dissolve a link: the same.
    ["an anchor past a pointy destination's `</a >`, its own `</a>` on its next line", `![x](</a >) y\n\n<a href="${H}">Tok6 <q>q</q>\nTok7</a> z\nKept.\n\nMore </a>`, `${RESTRICTED}\n\n${RESTRICTED}\n${RESTRICTED}\nKept.\n\nMore </a>`],
    ["the same, the destination on a block quote's next line", `> ![x](\n> </a >) y\n\n<a href="${H}">Tok6 <q>q</q>\nTok7</a> z\nKept.\n\nMore </a>`, `> ${RESTRICTED}\n> ${RESTRICTED}\n\n${RESTRICTED}\n${RESTRICTED}\nKept.\n\nMore </a>`],
    // A paragraph's own comment ends at its `-->`, as CommonMark ends it: it keeps nothing open.
    ["an anchor holding a paragraph's comment", `<a href="${H}">Tok6 <!-- c --> x</a>\nKept.`, `${RESTRICTED}\nKept.`],
    // A comment `<!-->` or `<!--->` ends at once, as a browser ends it: it keeps nothing open.
    ["an anchor holding a comment `<!-->`, in an HTML block", `<div>\n<a href="${H}">Tok6 <!--> x</a>\nKept.\n</div>`, `<div>\n${RESTRICTED}\nKept.\n</div>`],
    ["an anchor holding a comment `<!--->`, in an HTML block", `<div>\n<a href="${H}">Tok6 <!---> x</a>\nKept.\n</div>`, `<div>\n${RESTRICTED}\nKept.\n</div>`],
    // In an HTML block a `\` escapes nothing: the `</a>` after it ends the anchor.
    ["an anchor to a `</a>` after a `\\` in an HTML block", `<div>\n<a href="${H}">Tok6 \\</a>\nKept.\n</div>\n\nMore </a>`, `<div>\n${RESTRICTED}\nKept.\n</div>\n\nMore </a>`],
    // After an escaped `!`, the brackets are no image's: the `</a>` in them ends the anchor.
    ["an anchor to a `</a>` in brackets after an escaped `!`", `<a href="${H}">Tok6 \\![x</a>] y\n\nKept.\n\n</a>`, `${RESTRICTED}] y\n\nKept.\n\n</a>`],
    // Review: a definition renders no text, so its label holding an `<object>` keeps nothing open.
    // (In a list item, the first pass leaves it to the sweep.)
    ["a definition whose label holds an `<object>`", `- [Tok6<object>]: ${H}\n\nKept.\n\nSee [Tok6<object>].`, `- ${RESTRICTED}\n\nKept.\n\n${RESTRICTED}`],
    // Its `</a>` reaches past seven, and past any number closed before it.
    ["an anchor holding seven elements", `<div>\n<a href="${H}">Tok6${"<div>".repeat(7)}</a>\nKept.`, `<div>\n${RESTRICTED}\nKept.`],
    ["an anchor holding nine elements, closed", `<div>\n<a href="${H}">Tok6${"<div>x</div>".repeat(9)}</a>\nKept.\n</div>`, `<div>\n${RESTRICTED}\nKept.\n</div>`],
    ["an anchor holding nine elements nested and closed", `<div>\n<a href="${H}">Tok6${"<div>".repeat(9)}${"</div>".repeat(9)}</a>\nKept.\n</div>`, `<div>\n${RESTRICTED}\nKept.\n</div>`],
    // Elements opened before a link's text are no part of it: one in an HTML table's cell, or in nine
    // `<div>`s, its `[` unsure (a `]` in code), ends at its `]`.
    ["a link in a table's cell", `<table><tr><td>\n\nUse [Tok6 \`]\` y](${H})\n\nKept.\n\n</td></tr></table>`, `<table><tr><td>\n\n${RESTRICTED}\n\nKept.\n\n</td></tr></table>`],
    ["a link in nine `<div>`s", `${"<div>".repeat(9)}\n\nUse [Tok6 \`]\` y](${H})\n\nKept.`, `${"<div>".repeat(9)}\n\n${RESTRICTED}\n\nKept.`],
    // Never closed, it ends at the next link or anchor that renders.
    ["an anchor never closed, at a link", `<a href="${H}">Tok6\n\nTok7\n\n[Public](https://example.com) Kept.`, `${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n\n[Public](https://example.com) Kept.`],
    ["an anchor never closed, at an anchor", `<a href="${H}">Tok6\n\n<a href="https://example.com">Public</a> Kept.`, `${RESTRICTED}\n\n<a href="https://example.com">Public</a> Kept.`],
    ["an anchor never closed, at an anchor never closed", `<a href="${H}">Tok6\n\n<a href="https://example.com">Public Kept.`, `${RESTRICTED}\n\n<a href="https://example.com">Public Kept.`],
    ["an anchor never closed, at an autolink", `<a href="${H}">Tok6\n\n<https://example.com> Kept.`, `${RESTRICTED}\n\n<https://example.com> Kept.`],
    // A processing instruction an HTML block leaves open ends where the next other block starts, at
    // the `>` of the tag the renderer opens it with: the `</a>` after that block closes the anchor.
    ["an anchor past a processing instruction the next paragraph ends", `<div>\n<a href="${H}">Tok6<?\n\nx\n\n</a>\n\nKept.`, `<div>\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n\nKept.`],
    // So does an empty list item's `<ul><li>`, a block the renderer writes a `>` for too.
    ["an anchor past a processing instruction an empty list item ends", `<div>\n<a href="${H}">Tok6<?\n\n-\n\n</a>\n\nKept.`, `<div>\n${RESTRICTED}\n${RESTRICTED}\n-${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n\nKept.`],
    // An `<svg>` closed, or self-closing, opens nothing an anchor after it is foreign in. (Across
    // blocks, so the pass in place leaves it to the sweep.)
    ["an anchor after a self-closing `<svg/>`", `<svg/> x\n\n<a href="${H}">Tok6\n\nx </a>\nKept.`, `<svg/> x\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\nKept.`],
    ["an anchor after an `<svg>` closed", `<svg></svg> x\n\n<a href="${H}">Tok6\n\nx </a>\nKept.`, `<svg></svg> x\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\nKept.`],
    // An escaped `\<a` in a paragraph's text is text (commonmark.js writes `&lt;a`): only its tag goes.
    ["an escaped anchor never closed", `\\<a href="${H}">Tok6\n\nKept.`, `${RESTRICTED}\n\nKept.`],
    ["an escaped anchor never closed, in an image's description", `![\\<a href="${H}">Tok6](y)\n\nKept.`, `${RESTRICTED}\n\nKept.`],
  ])("keeps the text after %s", (_name, text, redacted) => {
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  // With no `</a>` that may close it, it's never closed: a browser links the rest, `Tail.` too.
  it("reads an anchor whose only `</a>` is in code to the end", () => {
    const out = redactLinks(`<a href="${H}">Tok6\nTok7 \`</a>\`\nTail.`, from, site, nina);
    expect(out).toBe(`${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`);
  });

  // Review, round 3: nor sooner where the last `</a>` that may render stands before its tag.
  it("reads an anchor whose only `</a>` after it is in code to the end, past one that renders before it", () => {
    const out = redactLinks(`x </a>\n\n<a href="${H}">Tok6\nTok7 \`</a>\`\nTail.`, from, site, nina);
    expect(out).toBe(`x </a>\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`);
  });
});

describe("link redaction: an anchor reads past what a GFM table holds", () => {
  // Found in review of the v0.6.0 notes (PR 129), on main too. commonmark.js has no tables: it
  // reads a pipe table as a paragraph of pipes, where a link, anchor or `</a>` in a row ends a
  // hidden anchor never closed before it. A GFM renderer that shows raw HTML writes that anchor
  // in a `<p>` of its own, then a `<table>`: the `</p>` leaves the anchor in the browser's list of
  // formatting elements, which rebuilds it around the table, and each cell's marker hides it from
  // a link, anchor or `</a>` in the cell. The cells, and the text after the table, are the hidden
  // link's. So these are judged as a browser reads a GFM renderer's HTML: core's own GFM parse
  // (the web app's), rendered with its raw HTML, the web app's scroll wrapper taken off, so its
  // `<table>` is GitHub's.
  const site = makeRepo({
    ...INDEX,
    "knowledge/runbooks/deploy-legacy.md": page({ id: "deploy-legacy", title: "Deploy legacy" }),
    "knowledge/sec/x.md": page({ id: "x", title: "X", owner_team: "security", acl: "security", slug: "/runbooks/hidden-route" }),
  });
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/runbooks/deploy-legacy.md";
  const H = "hidden-route";
  const gfmHtml = (text: string) =>
    new HtmlRenderer()
      .render(parseGfm(text))
      .replace(/<div class="dw-table-scroll"><table>/g, "<table>")
      .replace(/<\/table><\/div>/g, "</table>");
  // The text of the hidden links a browser shows.
  const shownByGfm = (text: string) =>
    Array.from(createDocument(gfmHtml(text)).querySelectorAll(`a[href="${H}"]`))
      .map((a) => a.textContent)
      .join(" ");
  const table = (row: string) => `| Tok2 | b |\n|---|---|\n${row}\n| Tok6 | c |`;
  const indented = (s: string, prefix: string) => s.split("\n").join(`\n${prefix}`);
  // The text of the hidden links a browser shows in HTML GitHub's renderer writes, raw.
  const shownIn = (html: string) =>
    Array.from(createDocument(html).querySelectorAll(`a[href="${H}"]`))
      .map((a) => a.textContent)
      .join(" ");
  const githubTable = "<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n</table>\n";
  it.each<[string, string, string?]>([
    ["a link in a body row", `<a href="${H}">Tok1\n\n${table("| [x](https://example.com/ok) | Tok5 |")}\n\nTok7`],
    ["a link in the header row", `<a href="${H}">Tok1\n\n| [x](https://example.com/ok) | Tok2 |\n|---|---|\n| Tok5 | b |\n| Tok6 | c |\n\nTok7`],
    // The control: with no link in it, commonmark.js's paragraph of pipes ends nothing either.
    ["a table with no link", `<a href="${H}">Tok1\n\n${table("| Tok4 | Tok5 |")}\n\nTok7`],
    ["two tables, a link in each", `<a href="${H}">Tok1\n\n${table("| [x](https://example.com/ok) | Tok5 |")}\n\nTok3\n\n| Tok8 | [y](https://example.com/ok2) |\n|---|---|\n| Tok9 | d |\n\nTok7`],
    ["a table in a list item", `- <a href="${H}">Tok1\n\n  ${indented(table("| [x](https://example.com/ok) | Tok5 |"), "  ")}\n\nTok7`],
    ["a table in a block quote", `> <a href="${H}">Tok1\n>\n> ${indented(table("| [x](https://example.com/ok) | Tok5 |"), "> ")}\n\nTok7`],
    ["a raw anchor in a cell", `<a href="${H}">Tok1\n\n${table('| <a href="https://example.com/ok">x</a> | Tok5 |')}\n\nTok7`],
    ["an autolink in a cell", `<a href="${H}">Tok1\n\n${table("| <https://example.com/ok> | Tok5 |")}\n\nTok7`],
    ["a `</a>` in a cell", `<a href="${H}">Tok1\n\n${table("| x </a> | Tok5 |")}\n\nTok7`],
    // A table interrupts a paragraph: the anchor's line is a paragraph of its own. (The pass in
    // place cut the anchor to the `</a>` in the header row, and left the rows.)
    ["a link in a body row, the table interrupting the anchor's paragraph", `<a href="${H}">Tok1\n${table("| [x](https://example.com/ok) | Tok5 |")}\n\nTok7`],
    ["a `</a>` in the header row, the table interrupting the anchor's paragraph", `<a href="${H}">Tok1\n| x </a> | Tok2 |\n|---|---|\n| Tok5 | c |\n\nTok7`],
    // A table ends at a line that starts a block, one that can't interrupt a CommonMark paragraph
    // too: GFM reads the lines after it as blocks, commonmark.js as the paragraph's. Here an
    // indented line is code, its link text. And a line with no pipe is a row.
    ["a link GFM reads as indented code after the table", `<a href="${H}">Tok1\n\n| Tok2 | b |\n|---|---|\n| Tok5 | c |\n    [x](https://example.com/ok)\nTok7`],
    ["a link in a row with no pipe", `<a href="${H}">Tok1\n\n| Tok2 | b |\n|---|---|\n| Tok5 | c |\n[x](https://example.com/ok) Tok6\n\nTok7`],
    // What runs from the line before the table into its header row is no link, anchor or `</a>`
    // to GFM: that line is a paragraph of its own.
    ["a link from the line before the table into its header row", `<a href="${H}">Tok1 [x\n| y](https://example.com/ok) | Tok2 |\n|---|---|\n| Tok5 | c |\n\nTok7`],
    ["a link whose destination runs from the line before the table into its header row", `<a href="${H}">Tok1 [x](\n|y) | Tok2 |\n|---|---|\n| Tok5 | c |\n\nTok7`],
    ["a reference whose label runs from the line before the table into its header row", `<a href="${H}">Tok1 [x][a\n| b] | Tok2 |\n|---|---|\n| Tok5 | c |\n\nTok7\n\n[a | b]: https://example.com/ok`],
    // (To a renderer with tables alone, as written here. GitHub also links the bare URL left on the
    // line before, which ends the anchor there.)
    ["an anchor from the line before the table into its header row", `<a href="${H}">Tok1 <a href="https://example.com/ok"\ntitle="q">x | Tok2 |\n|---|---|\n| Tok5 | c |\n\nTok7`, `<p><a href="${H}">Tok1 &lt;a href=&quot;https://example.com/ok&quot;</p>\n<table>\n<thead>\n<tr>\n<th>title=&quot;q&quot;&gt;x</th>\n<th>Tok2</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>Tok5</td>\n<td>c</td>\n</tr>\n</tbody>\n</table>\n<p>Tok7</p>\n`],
    ["a `</a>` from the line before the table into its header row", `<a href="${H}">Tok1 </a\n    >x | Tok2 |\n|---|---|\n| Tok5 | c |\n\nTok7`],
    // And an anchor CommonMark reads as code or a comment, one that runs from the line before the
    // table into its header row, renders to GFM, which reads that line alone; so does one GFM reads
    // after a table that ends early, where a code span CommonMark paired with a cell's backtick
    // ends sooner.
    ["an anchor in a code span that runs into the header row", "x ` <a href=\"" + H + "\">Tok1\n| y ` | b |\n|---|---|\n| Tok5 | c |\n\nTok7"],
    ["an anchor in a comment that runs into the header row", `x <!-- <a href="${H}">Tok1\n| y --> | b |\n|---|---|\n| Tok5 | c |\n\nTok7`],
    // On a line GFM reads after a table that ends early, an anchor renders as CommonMark reads it;
    // but a second table may interrupt that paragraph, and what ends it in CommonMark on the lines
    // after is in a cell, or none.
    ["an anchor after a table that ends early, past a link in a second table's header row", `| a | b |\n|---|---|\n    code\nx <a href="${H}">Tok5\n| [y](https://example.com/ok) | c |\n|---|---|\n| Tok6 | d |\n\nTok7`],
    ["an anchor after a table that ends early, past a link that runs into a second table's header row", `| a | b |\n|---|---|\n    code\nx <a href="${H}">Tok5 [y](\n|z) | c |\n|---|---|\n| Tok6 | d |\n\nTok7`],
    ["an anchor in a code span from a cell, after a table that ends early", "| a ` | b |\n|---|---|\n    code\nx <a href=\"" + H + "\">Tok5 ` </a>\nTok6 `\nTok7"],
    // Lines end at a lone carriage return too. (The pass in place cut to the `</a>` in the header row.)
    ["a `</a>` in the header row, the lines ending at lone carriage returns", `<a href="${H}">Tok1\r| x </a> | Tok2 |\r|---|---|\r| Tok5 | c |\r\rTok7`],
    // Review: GitHub's renderer reads these otherwise than core's GFM parse, which keeps a lazy
    // line in its list (the web app's choice), so they're judged on the HTML GitHub writes, written
    // out here (its API's sanitizer parses that again, closing the anchor). A lazy line after a
    // table in a list item closes the item to GitHub, a table being no paragraph to continue, and
    // commonmark.js reads it in the item's paragraph: past the blank line, an indented line is code
    // to one and a link to the other, and a fence opens in one and closes in the other. And a tag
    // alone on its line after a table opens an HTML block, which swallows a fence commonmark.js opens.
    ["a lazy line after a table in a list item, then an indented link", `- <a href="${H}">Tok1\n  | a | b |\n  |---|---|\ny\n\n    [z](https://example.com/ok) Tok3\n\nTok7`, `<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n<p>y</p>\n<pre><code>[z](https://example.com/ok) Tok3\n</code></pre>\n<p>Tok7</p>\n`],
    ["the same in a block quote", `> - <a href="${H}">Tok1\n>   | a | b |\n>   |---|---|\n> y\n>\n>     [z](https://example.com/ok) Tok3\n\nTok7`, `<blockquote>\n<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n<p>y</p>\n<pre><code>[z](https://example.com/ok) Tok3\n</code></pre>\n</blockquote>\n<p>Tok7</p>\n`],
    // (A tab reaches the next stop of four: the delimiter row stands at the item's column 4.)
    ["the same, the table's rows indented by a tab", `-   <a href="${H}">Tok1\n\t| a | b |\n\t|---|---|\n  y\n\n      [z](https://example.com/ok) Tok3\n\nTok7`, `<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n<p>y</p>\n<pre><code>  [z](https://example.com/ok) Tok3\n</code></pre>\n<p>Tok7</p>\n`],
    // A lazy line that starts with a pipe, as a row would: left of the rows, out of the block quote
    // with spaces to their column, or left of rows a tab indents to the item's column 4.
    ["a lazy row after a table in a list item, then an indented link", `- <a href="${H}">Tok1\n  | a | b |\n  |---|---|\n| y |\n\n    [z](https://example.com/ok) Tok3\n\nTok7`, `<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n<p>| y |</p>\n<pre><code>[z](https://example.com/ok) Tok3\n</code></pre>\n<p>Tok7</p>\n`],
    ["a lazy row padded out of a block quote after a table", `> - <a href="${H}">Tok1\n>   | a | b |\n>   |---|---|\n    | y |\n>\n>     [z](https://example.com/ok) Tok3\n\nTok7`, `<blockquote>\n<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n</blockquote>\n<pre><code>| y |\n</code></pre>\n<blockquote>\n<pre><code>[z](https://example.com/ok) Tok3\n</code></pre>\n</blockquote>\n<p>Tok7</p>\n`],
    ["a lazy row after a table a tab indents", `-   <a href="${H}">Tok1\n\t| a | b |\n\t|---|---|\n  | y |\n\n      [z](https://example.com/ok) Tok3\n\nTok7`, `<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n<p>| y |</p>\n<pre><code>  [z](https://example.com/ok) Tok3\n</code></pre>\n<p>Tok7</p>\n`],
    // Review, round 3: a row whose `>` stands further right matches the rows' markers and column
    // summed, but not the list item's column after its `>`; and in an HTML block, `<?` is a comment
    // to a browser, to its first `>`, where commonmark.js writes it as text, so the `</a>` it holds
    // ends nothing.
    ["a row whose block quote marker stands further right, after a table", `> - <a href="${H}">Tok1\n>   | a | b |\n>   |---|---|\n  > | y |\n>\n>     [z](https://example.com/ok) Tok3\n\nTok7`, `<blockquote>\n<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n<p>| y |</p>\n<pre><code>[z](https://example.com/ok) Tok3\n</code></pre>\n</blockquote>\n<p>Tok7</p>\n`],
    ["an anchor in an HTML block after a table, its `</a>` in a processing instruction", `| a | b |\n|---|---|\n<span>\n<a href="${H}">Tok1 <? </a> Tok2\nTok3\n\nTok7`, `${githubTable}<span>\n<a href="${H}">Tok1 <? </a> Tok2\nTok3\n<p>Tok7</p>\n`],
    // Review, round 4: past a lazy line, GitHub's paragraph may run past commonmark.js's (an
    // indented `#` is a heading in the list item to commonmark.js, text to GitHub), so a backtick
    // before the `</a>` pairs to GitHub only; and in an HTML block GitHub opens after a table, an
    // escaped `\<a` is a `\` and an anchor, its `</a>` in a processing instruction. And lines that
    // end at `\r` and `\n` both.
    ["a code span GitHub's paragraph closes past commonmark.js's, after a lazy line", "- x\n  | a | b |\n  |---|---|\ny <a href=\"" + H + "\">Tok1 ` </a>\n    # ` Tok2\n\nTok7", `<ul>\n<li>x\n${githubTable}</li>\n</ul>\n<p>y <a href="${H}">Tok1 <code>&lt;/a&gt; #</code> Tok2</p>\n<p>Tok7</p>\n`],
    ["an image's description GitHub's paragraph closes past commonmark.js's, after a lazy line", `- x\n  | a | b |\n  |---|---|\ny <a href="${H}">Tok1 ![z </a>\n    # ](https://example.com/i.png) Tok2\n\nTok7`, `<ul>\n<li>x\n${githubTable}</li>\n</ul>\n<p>y <a href="${H}">Tok1 <img src="https://example.com/i.png" alt="z &lt;/a&gt; #" /> Tok2</p>\n<p>Tok7</p>\n`],
    ["an escaped anchor in an HTML block after a table, its `</a>` in a processing instruction", `| a | b |\n|---|---|\n<span>\n\\<a href="${H}">Tok1 <? </a> Tok2\nTok3\n\nTok7`, `${githubTable}<span>\n\\<a href="${H}">Tok1 <? </a> Tok2\nTok3\n<p>Tok7</p>\n`],
    // And at `\r\n`: the sweep reads each `\r\n` as `\n`, so a line blank there is blank to it too.
    ["a link in a body row, the lines ending at `\\r\\n`", `<a href="${H}">Tok1\r\n\r\n| Tok2 | b |\r\n|---|---|\r\n| [x](https://example.com/ok) | Tok5 |\r\n| Tok6 | c |\r\n\r\nTok7`],
    ["an anchor whose tag runs over a blank line past a tag after a table, the lines ending at `\\r\\n`", `| a |\r\n|---|\r\n<span>\r\n<a title="x\r\n\r\ny " z\r\n\r\n<div>\r\n" href=${H}>Tok1\r\n\r\nTok7`, `<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n<span>\n<a title="x\n<p>y &quot; z</p>\n<div>\n" href=${H}>Tok1\n<p>Tok7</p>\n`],
    ["a `</a>` in the header row, the lines ending at `\\r` and `\\n`", `<a href="${H}">Tok1\r| x </a> | Tok2 |\r|---|---|\r| Tok5 | c |\n\nTok7`],
    // Review, round 5: an anchor a browser reads and CommonMark's pattern refuses (`q<r`, an
    // attribute's name to a browser), raw in an HTML block GitHub opens after a table, inside a value
    // that runs there from before the table to commonmark.js.
    ["an anchor only a browser reads, in an HTML block after a table, in a value from before it", `x <b title="z\n| a |\n|---|\n<span>\n<a href=${H} q<r>Tok1\nTok2"> Tok3\n\nTok7`, `<p>x &lt;b title="z</p>\n<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n<span>\n<a href=${H} q<r>Tok1\nTok2"> Tok3\n<p>Tok7</p>\n`],
    // Review, round 6: what a browser carries into such a block (a value a tag before it opened,
    // across a line that starts with a tag), one a list item from `2.` opens, and one indented.
    ["an anchor only a browser reads, past a value a tag in an HTML block after a table carries", `x <b title='z\n| a |\n|---|\n<span>\n<i title='w\n<u title="v'><a href=${H} q<r>\nTok1\n\nTok7`, `<p>x &lt;b title='z</p>\n<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n<span>\n<i title='w\n<u title="v'><a href=${H} q<r>\nTok1\n<p>Tok7</p>\n`],
    ["an anchor only a browser reads, in an HTML block a list item from `2.` opens after a table", `x <b title="z\n| a |\n|---|\n2. <div><a href=${H} q<r>\n   Tok1\n\nTok7`, `<p>x &lt;b title="z</p>\n<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n<ol start="2">\n<li><div><a href=${H} q<r>\nTok1</li>\n</ol>\n<p>Tok7</p>\n`],
    ["an anchor only a browser reads, in an indented HTML block after a table", `x <b title="z\n| a |\n|---|\n  <span>\n<a href=${H} q<r>Tok1\nTok2"> Tok3\n\nTok7`, `<p>x &lt;b title="z</p>\n<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n  <span>\n<a href=${H} q<r>Tok1\nTok2"> Tok3\n<p>Tok7</p>\n`],
    // Review, round 7: one whose tag runs past the next such `<a` (both in a value these read from
    // before the table), its href after it, which the next reads inside a value of its own: no
    // reading sees the href, so its lines fail closed.
    ["an anchor only a browser reads, its href past another such `<a` in its value", `x <b title='z\n| a |\n|---|\n<span>\n<a q<r title="<a z=" href=${H}>Tok1\nTok7`, `<p>x &lt;b title='z</p>\n<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n<span>\n<a q<r title="<a z=" href=${H}>Tok1\nTok7\n`],
    // Review, round 8: a tag these read over a blank line, past a tag after a table: what follows the
    // blank line is a paragraph to GitHub, its quote written `&quot;`, which a browser reads on past.
    ["an anchor whose tag runs over a blank line past a tag after a table", `| a |\n|---|\n<span>\n<a title="x\n\ny " z\n\n<div>\n" href=${H}>Tok1\n\nTok7`, `<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n</table>\n<span>\n<a title="x\n<p>y &quot; z</p>\n<div>\n" href=${H}>Tok1\n<p>Tok7</p>\n`],
    ["an anchor past fences a lazy line after a table in a list item pairs otherwise", "- x\n  | a | b |\n  |---|---|\ny\n\n  ```\n[z](https://example.com/ok)\n```\n<a href=\"" + H + "\">Tok1\n\nTok7", `<ul>\n<li>x\n${githubTable}</li>\n</ul>\n<p>y</p>\n<pre><code>[z](https://example.com/ok)\n</code></pre>\n<p><a href="${H}">Tok1</p>\n<p>Tok7</p>\n`],
    // Review, round 2: a lazy line padded to the rows' column, out of the block quote, closes it to
    // GitHub and opens indented code; a list item from `2.` (which can't interrupt a paragraph)
    // opens a list after a table, holding a fence; and a tag alone after a table opens an HTML
    // block holding the next table's rows, where a link is text.
    ["a lazy line padded out of a block quote after a table", `> - <a href="${H}">Tok1\n>   | a | b |\n>   |---|---|\n    y\n>\n>     [z](https://example.com/ok) Tok3\n\nTok7`, `<blockquote>\n<ul>\n<li><a href="${H}">Tok1\n${githubTable}</li>\n</ul>\n</blockquote>\n<pre><code>y\n</code></pre>\n<blockquote>\n<pre><code>[z](https://example.com/ok) Tok3\n</code></pre>\n</blockquote>\n<p>Tok7</p>\n`],
    ["an anchor past a fence a list item from `2.` after a table holds", "| a | b |\n|---|---|\n2. y\n\n   ```\n<a href=\"" + H + "\">Tok1\nTok2\n\nTok7", `${githubTable}<ol start="2">\n<li>\n<p>y</p>\n<pre><code></code></pre>\n</li>\n</ol>\n<p><a href="${H}">Tok1\nTok2</p>\n<p>Tok7</p>\n`],
    ["an anchor in a row an HTML block holds, past a link on its line", `| t |\n|---|\n<span>\n| a | b |\n|---|---|\n| <a href="${H}">Tok5 [y](https://example.com/ok) | c |\n\nTok7`, `<table>\n<thead>\n<tr>\n<th>t</th>\n</tr>\n</thead>\n</table>\n<span>\n| a | b |\n|---|---|\n| <a href="${H}">Tok5 [y](https://example.com/ok) | c |\n<p>Tok7</p>\n`],
    // (Nor an autolink: raw in such a block, it's no anchor to a browser.)
    ["an anchor in a row an HTML block holds, past an autolink on its line", `| t |\n|---|\n<span>\n| a | b |\n|---|---|\n| <a href="${H}">Tok5 <https://example.com/ok> | c |\n\nTok7`, `<table>\n<thead>\n<tr>\n<th>t</th>\n</tr>\n</thead>\n</table>\n<span>\n| a | b |\n|---|---|\n| <a href="${H}">Tok5 <https://example.com/ok> | c |\n<p>Tok7</p>\n`],
    // A definition whose title runs into the header row is none to GFM, which reads the line before
    // apart, its title open: the reference after is text. (GitHub links the definition's bare URL,
    // which ends the anchor sooner; cmark-gfm's table alone doesn't, as written here.)
    ["an anchor past a reference whose definition runs into the header row", `<a href="${H}">Tok1\n\n[foo]: https://example.com/ok 'x\n| y | b '\n|---|---|\n| Tok5 | c |\n\n[foo] Tok3\n\nTok7`, `<p><a href="${H}">Tok1</p>\n<p>[foo]: https://example.com/ok 'x</p>\n<table>\n<thead>\n<tr>\n<th>y</th>\n<th>b '</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>Tok5</td>\n<td>c</td>\n</tr>\n</tbody>\n</table>\n<p>[foo] Tok3</p>\n<p>Tok7</p>\n`],
    // An anchor in a tag's value that runs into the header row: whole to commonmark.js, which
    // reads no anchor, and cut to GFM, where the anchor renders.
    ["an anchor in a tag's value that runs into the header row", `<span title="<a href='${H}'>Tok1\n| x"> | b |\n|---|---|\n| Tok5 | c |\n\nTok7`],
    ["an anchor past a fence a tag alone on its line after a table swallows", "| a | b |\n|---|---|\n<span>\n```\n\n<a href=\"" + H + "\">Tok1\n\nTok7", `${githubTable}<span>\n\`\`\`\n<p><a href="${H}">Tok1</p>\n<p>Tok7</p>\n`],
  ])("%s", (_name, text, github) => {
    const shown = github === undefined ? shownByGfm(text) : shownIn(github);
    expect(shown, "a browser shows it as a hidden link's text").toContain("Tok7");
    const out = redactLinks(text, from, site, nina);
    expect([...leaks(out, from, site, nina), ...labelsLeft(text, out, from, site, nina)]).toEqual([]);
    for (const word of new Set(shown.match(/Tok\d+/g))) expect(out, `the hidden link's ${word}`).not.toContain(word);
    expect(shownByGfm(out), "no hidden link is left").toBe("");
  });

  // Where both readings end it, it ends there.
  it.each([
    ["an anchor closed on the line before a table", `See <a href="${H}">Tok1</a> here\n| a | b |\n|---|---|\n| c | d |\n\nKept.`, `See ${RESTRICTED} here\n| a | b |\n|---|---|\n| c | d |\n\nKept.`],
    ["an anchor closed after a table", `<a href="${H}">Tok1\n\n| a | b |\n|---|---|\n| c | d |\n\nTok7 </a>\nKept.`, `${Array(7).fill(RESTRICTED).join("\n")}\nKept.`],
    ["an anchor never closed, at a link after a table", `<a href="${H}">Tok1\n\n${table("| [x](https://example.com/ok) | Tok5 |")}\n\nTok7\n\n[Public](https://example.com) Kept.`, `${Array(8).fill(RESTRICTED).join("\n")}\n\n[Public](https://example.com) Kept.`],
    // In its own cell, on its tag's line, its `</a>` ends it: a cell's end would, and the line goes
    // whole. (The pass in place leaves it to the sweep.)
    ["an anchor closed in its cell", `| <a href="${H}">Tok1</a> x | b |\n|---|---|\n| c | d |\n\nKept.`, `| ${RESTRICTED} | |\n|---|---|\n| c | d |\n\nKept.`],
    // Its tag over two lines, its `</a>` on the tag's last line: GFM reads the tag whole in one block
    // or not at all. (Past a list item from `2.`, the table's lines run to the end.)
    ["an anchor whose tag runs over two lines, closed on its last", `| a | b |\n|---|---|\n2. y\n<a\n  href="${H}">Tok1</a>\n\nKept.`, `| a | b |\n|---|---|\n2. y\n${RESTRICTED}\n  ${RESTRICTED}\n\nKept.`],
    // An escaped `\<a` is text, to GFM too: it reads to its first `</a>` as written, as before.
    ["an escaped anchor, its first `</a>` in the header row", `\\<a href="${H}">Tok1\n| x </a> | Tok2 |\n|---|---|\n| Tok5 | c |\n\nTok7`, `${RESTRICTED}\n| ${RESTRICTED} | |\n|---|---|\n| Tok5 | c |\n\nTok7`],
    ["an anchor closed in a body row's cell", `| a | b |\n|---|---|\n| <a href="${H}">Tok1</a> | d |\n| e | f |\n\nKept.`, `| a | b |\n|---|---|\n| ${RESTRICTED} |\n| e | f |\n\nKept.`],
  ])("keeps the text after %s", (_name, text, redacted) => {
    expect(redactLinks(text, from, site, nina)).toBe(redacted);
  });

  // An anchor only a browser reads, closed before the next such `<a`, or open at the page's end
  // with no `<a` after: no reading is cut short, and the page stays.
  it.each([
    ["two anchors only a browser reads, each closed", `x <b title='z\n| a |\n|---|\n<span>\n<a q<r href=https://example.com/ok>x</a> <a q<r href=https://example.com/ok2>y</a>\n\nKept.`],
    ["an anchor only a browser reads, open at the page's end", `x <b title='z\n| a |\n|---|\n<span>\n<a q<r href=https://example.com/ok`],
  ])("keeps %s, past a tag after a table", (_name, text) => {
    expect(redactLinks(text, from, site, nina)).toBe(text);
  });

  // A table past lines that end at a lone `\r` (read as `\n`, the anchor's lines are the sweep's).
  it("takes an anchor in a table's row past lines that end at a lone carriage return", () => {
    const out = redactLinks(`x\r\r| <a href="${H}">Tok1</a> | b |\r|---|---|\r| c | d |`, from, site, nina);
    expect(out).not.toContain(H);
    expect(out).not.toContain("Tok1");
  });

  // That fail-closed reading is for a reader with a page hidden: to one who sees every page, the
  // page stays as written.
  it("keeps a page whose anchor only a browser reads runs past another, for a reader who sees every page", () => {
    const text = `x <b title='z\n| a |\n|---|\n<span>\n<a q<r title="<a z=" href=${H}>Tok1\nTok7`;
    const sam: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
    expect(redactLinks(text, from, site, sam)).toBe(text);
  });

  // Which lines a GFM renderer may read otherwise: read loosely, so as to take every renderer's
  // tables. `held`, from a header row to the next line blank in its block quotes; `around`, from
  // the first line of its paragraph.
  const linesOf = (text: string, which: "held" | "around") => {
    const tables = gfmTableLines(text);
    const starts = [0, ...[...text.matchAll(/\r\n|\r|\n/g)].map((m) => m.index + m[0].length)];
    return starts.flatMap((at, l) => (tables?.[which](at, at) ? [l] : []));
  };
  it.each([
    ["a table", "x\n\n| a | b |\n|---|---|\n| c | d |\n\ny", [2, 3, 4], [2, 3, 4]],
    ["a table, and its paragraph's lines before it", "x\nw\n| a | b |\n|---|---|\n\ny", [2, 3], [0, 1, 2, 3]],
    ["a table, and its rows to a blank line", "| a | b |\n|---|---|\n| c | d |\n|e|\n\ny", [0, 1, 2, 3], [0, 1, 2, 3]],
    ["a table with no outer pipes, and its rows to a blank line", "a | b\n--|--\nc | d\n\ny", [0, 1, 2], [0, 1, 2]],
    // Past a line that isn't a plain row, to the end.
    ["a table, an indented line after it", "| a | b |\n|---|---|\n    code\nz\n\ny", [0, 1, 2, 3, 4, 5], [0, 1, 2, 3, 4, 5]],
    ["a table, a list item from `2.` after it", "| a |\n|---|\n2. y\n\nz", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
    // A table with no outer pipes: a row that may open a block GFM opens and commonmark.js doesn't
    // (an empty list item, one from `2.`, a tag alone), to the end.
    ["a table with no outer pipes, an empty list item after it", "a | b\n--|--\nc | d\n-\n\nz", [0, 1, 2, 3, 4, 5], [0, 1, 2, 3, 4, 5]],
    ["a table with no outer pipes, an empty `*` item after it", "a | b\n--|--\n*\n\nz", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
    ["a table with no outer pipes, an empty `+` item after it", "a | b\n--|--\n+\n\nz", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
    ["a table with no outer pipes, a list item from `2.` after it", "a | b\n--|--\n2. y\n\nz", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
    ["a table with no outer pipes, a tag alone after it", "a | b\n--|--\n<span>\n\nz", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
    ["a table in a block quote, a lazy line padded to its column", "> | a |\n> |---|\n  y\n\nz", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
    ["two tables", "| a |\n|---|\n\nx\n| b |\n|---|\n\ny", [0, 1, 4, 5], [0, 1, 3, 4, 5]],
    ["a table in a block quote, to a line blank in it", "> | a |\n> |---|\n> | c |\n>\n> y", [0, 1, 2], [0, 1, 2]],
    ["a table in a list item", "- x\n  | a | b |\n  |---|---|\n\ny", [1, 2], [0, 1, 2]],
    ["a delimiter row behind a list's marker", "a | b\n* |---|---|", [0, 1], [0, 1]],
    // cmark-gfm's table needs no pipe; markdown-it's a pipe in its header row alone.
    ["a delimiter row with no pipe, a colon in it", "a\n:--", [0, 1], [0, 1]],
    ["a header row with a pipe over dashes alone", "| a |\n---", [0, 1], [0, 1]],
    ["a table, its lines ending at lone carriage returns", "x\r\r| a |\r|---|\r\ry", [2, 3], [2, 3]],
    // Past a line left of the delimiter row, or one that starts with a tag, to the end.
    ["a table in a list item, a lazy line after it", "- x\n  | a |\n  |---|\ny\n\nz", [1, 2, 3, 4, 5], [0, 1, 2, 3, 4, 5]],
    ["a table, a tag alone after it", "| a |\n|---|\n<span>\n\nz", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
    ["a table in a block quote, rows further in", "> | a |\n> |---|\n>   | b |\n\nz", [0, 1, 2], [0, 1, 2]],
    ["no table: a setext heading's underline", "Title\n---\n\ny", [], []],
    ["no table: pipes and no dash", "a | b\n| | |", [], []],
    ["no table: a delimiter row after a blank line", "a\n\n|---|---|", [], []],
  ])("reads the lines GFM may read otherwise: %s", (_name, text, held, around) => {
    expect(linesOf(text, "held")).toEqual(held);
    expect(linesOf(text, "around")).toEqual(around);
  });

  // And whether a definition may stand on a table paragraph's lines.
  it.each([
    ["a definition in a table's paragraph", "x\n[a]: b\n| c |\n|---|", true],
    ["a definition before a table's paragraph", "x\n\n[a]: b\n\n| c |\n|---|", false],
  ])("reads %s", (_name, text, defines) => {
    expect(gfmTableLines(text)?.defines).toBe(defines);
  });
});

describe("link redaction: full URLs to the docs site (site_url)", () => {
  const config = `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n`;
  const site = makeRepo(
    {
      ...INDEX,
      "knowledge/guides/intro.md": page({ id: "intro", title: "Intro" }),
      "knowledge/handbook-page.md": page({ id: "handbook", title: "Handbook" }),
      "knowledge/sec/hsm.md": page({ id: "hsm", title: "HSM", owner_team: "security", acl: "security" }),
      // Review, round 4: slugs a URL in text would be cut short of.
      "knowledge/sec/v1.md": page({ id: "v1", title: "HSM v1", owner_team: "security", acl: "security", slug: "/handbook(v1)" }),
      "knowledge/sec/v2.md": page({ id: "v2", title: "HSM v2", owner_team: "security", acl: "security", slug: "/handbook_" }),
    },
    { config },
  );
  afterAll(site.cleanup);
  const nina: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: true };
  const from = "knowledge/guides/intro.md";

  it("loads the key", () => expect(site.config.site_url).toBe("https://docs.example.com/docs/"));

  it.each([
    ["a hidden page's URL", "[HSM](https://docs.example.com/docs/sec/hsm)"],
    ["with a trailing slash, a query and a fragment", "[HSM](https://docs.example.com/docs/sec/hsm/?x=1#top)"],
    // Review, round 4: the host and port match exactly; the scheme doesn't (http shows the same route).
    ["in another case, with the default port and a trailing dot", "[HSM](https://Docs.Example.com.:443/docs/sec/hsm)"],
    ["over http", "[HSM](http://docs.example.com/docs/sec/hsm)"],
    ["as an autolink", "<https://docs.example.com/docs/sec/hsm>"],
    ["as a bare URL", "see https://docs.example.com/docs/sec/hsm."],
    ["without a scheme, in text", "see docs.example.com/docs/sec/hsm"],
    ["in code", "run `curl https://docs.example.com/docs/sec/hsm`"],
    ["as a protocol-relative link", "[HSM](//docs.example.com/docs/sec/hsm)"],
    ["as an href", '<a href="https://docs.example.com/docs/sec/hsm">HSM</a>'],
    ["a route on the site naming nothing", "[Gone](https://docs.example.com/docs/guides/gone)"],
    // A renderer percent-encodes it, and so does the parser that says what a page links (the ACL fuzz, with tables).
    ["the same, with a character its link writes encoded", "[Gone](https://docs.example.com/docs/guides/intro<br/>)"],
    ["the same, its host encoded too", "[Gone](https://docs%2eexampl%65.com/docs/guides/intro<br/>)"],
    ["the same, as an autolink", "<https://docs%2Eexample.com/docs/guides/café>"],
    ["the same, with a letter not in ASCII", "[Gone](https://docs.example.com/docs/guides/café)"],
    ["an autolink to a slug holding a parenthesis, beside a visible page at the shorter route", "<https://docs.example.com/docs/handbook(v1)>"],
    ["a bare URL to a slug ending in an underscore", "see https://docs.example.com/docs/handbook_ now"],
    // Code review, round 3, rebutted: a URL elsewhere holding the site's URL to a hidden page
    // (an archive's copy) is a link to that page; URLs elsewhere count by the pages they
    // name, as one ending in a hidden page's path does.
    ["another site's URL holding a hidden page's", "[archive](https://web.archive.org/web/2026/https://docs.example.com/docs/sec/hsm)"],
    // Code review, round 4: from every place the site's host starts, not the first only.
    ["another site's URL holding the host twice, then a hidden page's URL", "[archive](https://web.archive.org/web/docs.example.com/https://docs.example.com/docs/sec/hsm)"],
    // Merge gate, PR 53, round 3: userinfo between the scheme and the host.
    ["another site's URL holding the site's with userinfo, over http on port 80", "[archive](https://web.archive.org/web/http://user@docs.example.com:80/docs/sec/hsm)"],
    // Found by the fuzz: an encoded host is the site's to a browser; a paired `)` stays.
    ["another site's URL holding the site's with its host encoded", "see https://web.archive.org/web/2026/https://docs.exampl%65%2Ecom/docs/sec/hsm now"],
    // Code review, round 8: the same with no `//` before it, and with IDNA's dot and a soft hyphen.
    ["another site's URL holding the site's host in fullwidth letters, with no scheme", "[archive](https://web.archive.org/web/\uff44\uff4f\uff43\uff53.example.com/docs/sec/hsm)"],
    ["another site's URL holding the site's host with an ideographic full stop", "see https://web.archive.org/web/docs\u3002example.com/docs/sec/hsm now"],
    ["another site's URL holding the site's host with a soft hyphen", "see https://web.archive.org/web/do\u00adcs.example.com/docs/sec/hsm now"],
    // A host a URL parser maps (fullwidth letters) is the site's to a browser too.
    ["another site's URL holding the site's with its host in fullwidth letters", "see https://web.archive.org/web/2026/https://\uff44\uff4f\uff43\uff53.example.com/docs/sec/hsm now"],
    ["another site's URL holding the site's after encoded slashes", "[x](https://example.com/r/https:%2F%2Fdocs.example.com/docs/sec/hsm)"],
    // Read percent-decoded too, as a hidden page's path is in text.
    ["a hidden page's URL with encoded slashes", "[x](HTTP://Docs.Example.com.:80%2Fdocs/sec%2Fhsm)"],
    // Code review, round 5: an encoded host with no `//` before it.
    ["another site's URL holding the site's host encoded, with no scheme", "[archive](https://web.archive.org/web/docs%2eexample.com/docs/sec/hsm)"],
    // Found by the fuzz: the scheme says the port is its default (http's 80).
    ["a hidden page's URL over http on port 80, after a label", "[ref]:HTTP://Docs.Example.com.:80%2Fdocs/sec/hsm\n[ref]"],
    ["another site's URL holding a hidden slug with parentheses, in a link", "[x](https://web.archive.org/web/2026/https://docs.example.com/docs/handbook(v1))"],
    ["a token holding the site's host more times than it reads", `see ${"docs.example.com/".repeat(10)}x`],
    // Code review, round 6: eight places, each giving three readings, are kept; nine aren't.
    ["another site's URL holding nine of the site's", `[archive](https://archive.example/?${Array.from({ length: 9 }, (_, i) => `u${i}=https://docs.example.com/docs/`).join("&")})`],
    // Every line it spans: the sweep reads a line at a time, a destination across lines.
    ["an href broken across lines", '<a href="https://docs.example.com/docs/sec/\nhsm">HSM</a>'],
    // Found by the fuzz: `\` reaches the href as `%5C`, so the route is `guides\intro`, nothing.
    ["a link to a visible page's route with an escaped backslash", "[HSM](https://docs.example.com/docs/guides&bsol;intro)"],
    ["an autolink to a route naming nothing", "<https://docs.example.com/docs/guides/gone>"],
    // After a scheme a browser can't parse, it's still the site's URL to a reader.
    ["a hidden page's URL after a broken scheme", "see https:%2F/docs.example.com/docs/sec/hsm now"],
  ])("hides %s", (_name, text) => {
    const out = redactLinks(text, from, site, nina);
    expect(out.split("\n").every((l) => l.includes(RESTRICTED))).toBe(true);
    expect(out).not.toMatch(/HSM|Gone/);
  });

  it.each([
    ["a visible page's URL", "[Guide](https://docs.example.com/docs/handbook)"],
    ["another host", "[x](https://other.example.com/docs/sec/hsm)"],
    ["the same host outside the prefix", "[x](https://docs.example.com/blog/sec/hsm)"],
    ["the same host past a near prefix", "[x](https://docs.example.com/docs-archive/sec/hsm) and <https://docs.example.com/docsx>"],
    ["another host under www", "[x](https://www.docs.example.com/docs/sec/hsm)"],
    ["another port", "[x](https://docs.example.com:8443/docs/sec/hsm)"],
    ["a visible page's URL ending a sentence", "see https://docs.example.com/docs/handbook."],
    // An archive's copy of a visible page: a URL elsewhere counts by the page it holds.
    ["another site's URL holding a visible page's", "[archive](https://web.archive.org/web/2026/https://docs.example.com/docs/handbook)"],
    // A bare URL isn't a link to CommonMark, and text can cut one short: only a hidden page's hides it.
    ["a bare URL to a route naming nothing", "see https://docs.example.com/docs/guides/gone now"],
    ["a URL cut at markup that shows whole", "see [//docs.example.com/docs/guides/in](#x)tro now"],
    ["a footnote holding a URL to a route naming nothing", "Yearly.[^1]\n\n[^1]: https://docs.example.com/docs/guides/gone and more"],
    ["another site's URL holding eight of the site's", `[archive](https://archive.example/?${Array.from({ length: 8 }, (_, i) => `u${i}=https://docs.example.com/docs/`).join("&")})`],
    ["an attachment on the site", "![x](https://docs.example.com/docs/img/a.png)"],
  ])("keeps %s", (_name, text) => {
    expect(redactLinks(text, from, site, nina)).toBe(text);
  });

  // The URL sweep takes the line a definition's destination stands on, the line after its
  // label: the definition goes, and its reference with it (found by the fuzz, round 3).
  it("hides a reference whose definition's destination, on the next line, the URL sweep takes", () => {
    const out = redactLinks("[HSM]\n\n[HSM]:\nhttps:%2F/docs.example.com/docs/sec/hsm", from, site, nina);
    expect(out).not.toMatch(/HSM/);
  });

  // Found by the oracle reading titles: only the URL sweep reads an archive's copy as the
  // site's URL, and its title, on the next line, stayed.
  it("hides a definition's title on the next line, where the URL sweep takes the definition", () => {
    const text = "[HSM]\n\n[hsm]: https://web.archive.org/web/2026/https://docs.example.com/docs/sec/hsm\n  'Rotation policy'";
    const out = redactLinks(text, from, site, nina);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toMatch(/Rotation|policy/);
  });

  // Code review, round 4: the oracle missed the same; this is its positive control.
  it("the oracle reads a site URL from every place the host starts", () => {
    expect(leaks("[archive](https://web.archive.org/web/docs.example.com/https://docs.example.com/docs/sec/hsm)", from, site, nina)).not.toEqual([]);
  });

  // Found by the fuzz: in a raw HTML block a backslash escapes nothing, but a reader sees the
  // route (`broken\-route` as `broken-route`, a page that didn't load).
  it("hides a site URL to a hidden route written with an escape, in a raw HTML block", () => {
    const broken = makeRepo(
      { ...INDEX, "knowledge/broken-route.md": "---\ntitle: Broken\nslug: /broken-route\n---\nNo valid frontmatter.\n" },
      { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` },
    );
    try {
      const text = '<img src="x.png" alt="x">\n*[see](https://web.archive.org/web/\uff44\uff4f\uff43\uff53.example.com/docs/broken\\-route)*';
      expect(redactLinks(text, "knowledge/index.md", broken, nina)).toBe(`<img src="x.png" alt="x">\n${RESTRICTED}`);
    } finally {
      broken.cleanup();
    }
  });

  // Code review, round 7: an IPv6 host's brackets were read as a regex's class.
  it("reads a site_url on an IPv6 host", () => {
    const host = "[1111:1111:1111:1111:1111:1111:1111:1111]";
    const v6 = makeRepo(
      {
        ...INDEX,
        "knowledge/handbook-page.md": page({ id: "handbook", title: "Handbook" }),
        "knowledge/sec/hsm.md": page({ id: "hsm", title: "HSM", owner_team: "security", acl: "security" }),
      },
      { config: `${DEFAULT_CONFIG}site_url: http://${host}/docs/\n` },
    );
    try {
      expect(redactLinks(`[Guide](http://${host}/docs/handbook)`, "knowledge/index.md", v6, nina)).toBe(`[Guide](http://${host}/docs/handbook)`);
      // As a class, `[1111:…]` matched each `1` after a `=`: nine places, past the cap.
      const query = `[Guide](http://${host}/docs/handbook?${"abcdefghi".split("").map((k) => `${k}=1`).join("&")})`;
      expect(redactLinks(query, "knowledge/index.md", v6, nina)).toBe(query);
      expect(redactLinks(`[HSM](http://${host}/docs/sec/hsm)`, "knowledge/index.md", v6, nina)).toBe(RESTRICTED);
    } finally {
      v6.cleanup();
    }
  });

  it.each([
    ["ftp://docs.example.com/docs/", /http or https/],
    ["https://user:pw@docs.example.com/docs/", /no credentials, query or fragment/],
    ["https://docs.example.com/docs/?x=1", /no credentials, query or fragment/],
    ["docs.example.com/docs/", /site_url/],
  ])("refuses site_url %s", (url, message) => {
    expect(() => ConfigSchema.parse({ github: { org: "acme" }, site_url: url })).toThrow(message);
  });
});

describe("link redaction: where a reference starts", () => {
  it("ends on a text that starts with the relative path, and loads a page whose body does (the frontmatter form's reviews)", { timeout: 60_000 }, () => {
    // Stepping back over `../` and `./` before a hidden page's path read `startsWith` at a
    // negative position, which JavaScript reads from 0: a text that began with one looped
    // forever, and a page whose body began with one hung the server's load. In a child, so a
    // regression fails here, not hangs the suite.
    const copy = copyAcme();
    try {
      writeFileSync(join(copy.root, "knowledge/runbooks/starts-with-path.md"), page({ id: "starts-with-path", title: "Starts with a path" }, `${R} first.\n`));
      const module = (rel: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, rel)).href);
      const script = `
        const { redactLinks } = await import(${module("../src/core/acl.ts")});
        const { loadRepo } = await import(${module("../src/core/repo.ts")});
        const { KnowledgeService } = await import(${module("../src/core/service.ts")});
        const { LOCAL_IDENTITY } = await import(${module("../src/core/identity.ts")});
        const root = ${JSON.stringify(copy.root)};
        const repo = loadRepo(root);
        const texts = ${JSON.stringify([R, `./${R}`, `${R}\n`, `./../security/rotate-db-credentials.md now`])};
        const redacted = texts.map((t) => redactLinks(t, "knowledge/runbooks/deploy-legacy.md", repo, LOCAL_IDENTITY));
        const who = { get: async () => LOCAL_IDENTITY, fresh: async () => LOCAL_IDENTITY, github: null };
        const read = await new KnowledgeService(root, who, () => new Date("2026-11-02T12:00:00Z")).read({ id: "starts-with-path" });
        process.stdout.write(JSON.stringify({ redacted, content: read.content }));
      `;
      const out = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: join(import.meta.dirname, ".."), timeout: 30_000, encoding: "utf8" }));
      expect(out.redacted).toEqual([RESTRICTED, RESTRICTED, `${RESTRICTED}\n`, RESTRICTED]);
      expect(out.content).toBe(`${RESTRICTED}\n`);
    } finally {
      copy.cleanup();
    }
  });

  it("keeps a visible page whose path ends with a hidden page's repo path", () => {
    // Review, round 4: `archive/knowledge/security/x.md` holds the hidden
    // `knowledge/security/x.md` whole; the link resolves to the visible page.
    const copy = copyAcme();
    try {
      const page = join(copy.root, "knowledge/archive/knowledge/security/rotate-db-credentials.md");
      mkdirSync(dirname(page), { recursive: true });
      writeFileSync(page, readFileSync(join(copy.root, "knowledge/glossary.md"), "utf8").replace("id: glossary", "id: archived"));
      const deep = loadRepo(copy.root);
      for (const text of [
        "[a [b] c](archive/knowledge/security/rotate-db-credentials.md)",
        "<img src=\"https://github.com/acme/knowledge/blob/main/knowledge/archive/knowledge/security/rotate-db-credentials.md\">",
      ])
        expect(redactLinks(text, "knowledge/index.md", deep, LOCAL_IDENTITY)).toBe(text);
    } finally {
      copy.cleanup();
    }
  });

  it("tells a file name with an underscore from one without", () => {
    // Review, round 5: between letters an underscore is never emphasis, so the rendered
    // reading keeps it, and a visible `on_call.md` isn't a hidden `oncall.md`.
    const copy = copyAcme();
    try {
      const glossary = readFileSync(join(copy.root, "knowledge/glossary.md"), "utf8");
      writeFileSync(join(copy.root, "knowledge/runbooks/on_call.md"), glossary.replace("id: glossary", "id: on-call-visible"));
      writeFileSync(join(copy.root, "knowledge/runbooks/oncall.md"), glossary.replace("id: glossary", "id: on-call-hidden").replace(/^---\n/, "---\nacl: security\n"));
      writeFileSync(join(copy.root, "knowledge/runbooks/_oncall.md"), glossary.replace("id: glossary", "id: on-call-draft"));
      const both = loadRepo(copy.root);
      expect(both.byId.get("on-call-hidden")?.acl).toBe("security");
      // Review, round 7: a lone `_` isn't emphasis either; it shows as written.
      for (const text of ["[a [b] c](on_call.md)", "see on_call.md and runbooks/on_call.md", "[knowledge/runbooks/_oncall.md](_oncall.md)"]) expect(redactLinks(text, FROM, both, LOCAL_IDENTITY)).toBe(text);
      expect(redactLinks("[a [b] c](oncall.md)", FROM, both, LOCAL_IDENTITY)).toBe(RESTRICTED);
    } finally {
      copy.cleanup();
    }
  });

  it("doesn't read two links joined across a blank line as one URL", () => {
    // Joined, `…/index.md "title"` and `[x](team space/…)` would make a "URL" ending with
    // `security/rotate-db-credentials.md`; the link is to the visible team space page.
    const text = '[ref]: https://github.com/acme/knowledge/blob/main/knowledge/index.md "title"\n\n[x](\nteam%20space/security/rotate-db-credentials.md\n)';
    expect(redactLinks(text, "knowledge/glossary.md", repo, LOCAL_IDENTITY)).toBe(text);
  });

  it("reads a path that starts at a page's own directory as that directory's page", () => {
    // `security/rotate-db-credentials.md` is a hidden page's path under the root, and from
    // inside `team space/` it's the visible `team space/security/rotate-db-credentials.md`.
    const text = "[a [b] c](security/rotate-db-credentials.md)";
    expect(redactLinks(text, "knowledge/team space/plans.md", repo, LOCAL_IDENTITY)).toBe(text);
    expect(redactLinks(text, "knowledge/glossary.md", repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });

  it("doesn't let a start inside a URL that resolves to a visible page speak for the URL", () => {
    // Review, round 2. After the port's `:` the rest resolves, from runbooks/, to a visible
    // page; the URL itself, `public/..` normalized, is the hidden page.
    const copy = copyAcme();
    try {
      const page = join(copy.root, "knowledge/runbooks/443/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md");
      mkdirSync(dirname(page), { recursive: true });
      writeFileSync(page, readFileSync(join(copy.root, "knowledge/glossary.md"), "utf8").replace("id: glossary", "id: deep-copy"));
      const deep = loadRepo(copy.root);
      expect(deep.byId.get("deep-copy")?.acl).toBe("internal");
      const text = '<img src="https://github.com:443/acme/knowledge/blob/main/knowledge/public/../security/rotate-db-credentials.md">';
      expect(leaks(text, FROM, deep, LOCAL_IDENTITY)).not.toEqual([]);
      expect(redactLinks(text, FROM, deep, LOCAL_IDENTITY)).toBe(RESTRICTED);
      // And as a bare URL in text, which only the name sweep reads.
      const bare = "see https://github.com:443/acme/knowledge/blob/main/knowledge/public/../security/rotate-db-credentials.md now";
      expect(redactLinks(bare, FROM, deep, LOCAL_IDENTITY)).toBe(RESTRICTED);
    } finally {
      copy.cleanup();
    }
  });

  // Encoded, a space is the path's own, and a quote no start of one: as written, each says where a path may start.
  it("reads a visible page's path past more encoded spaces than it reads back by, though it ends as a hidden one's", () => {
    const r = makeRepo({ ...INDEX, "knowledge/a b c d/sec/x.md": page({ id: "a" }), "knowledge/sec/x.md": page({ id: "b", owner_team: "security", acl: "security" }) });
    try {
      for (const line of ["[x](a%20b%20c%20d/sec/x.md)", "See knowledge/a%20b%20c%20d/sec/x.md", "~See knowledge/a&#32;b&#32;c&#32;d/sec/x.md"]) expect(redactLinks(line, "knowledge/index.md", r, LOCAL_IDENTITY), line).toBe(line);
    } finally {
      r.cleanup();
    }
  });

  it("takes no line above a hidden page's path for an encoded quote in it, nor for one further back than it reads", () => {
    const text = (quote: string, far = "") => `They said ${quote}now is fine,\n${far}so please do go and see knowledge/security/rotate-db-credentials.md`;
    expect(redactLinks(text("&quot;"), FROM, repo, LOCAL_IDENTITY)).toBe(`They said &quot;now is fine,\n${RESTRICTED}`);
    expect(redactLinks(text('"'), FROM, repo, LOCAL_IDENTITY)).toBe(`${RESTRICTED}\n${RESTRICTED}`);
    const far = `${"and so on ".repeat(50)}\n`;
    expect(redactLinks(text('"', far), FROM, repo, LOCAL_IDENTITY)).toBe(`They said "now is fine,\n${far}${RESTRICTED}`);
  });

  it("reads a hidden page's path spelled out in text, with more spaces than it reads back by", () => {
    const text = "see a b c d/notes.md for it";
    expect(leaks(text, "knowledge/glossary.md", repo, LOCAL_IDENTITY)).not.toEqual([]);
    expect(redactLinks(text, "knowledge/glossary.md", repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });

  it("reads a path that enters a directory with a space and leaves it again", () => {
    // Review, round 6: `..` cancels `scratch folder`, a directory of the path's own, not
    // junk a start one character early leaves in front. (The oracle reads text paths
    // only up to a space, so this one is asserted directly.)
    // The hidden page is root-level, so no path under the root names it from its tail.
    const text = "see `../scratch folder/../team-secret.md` first";
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });

  it("reads a hidden page's path from this page's directory, spelled out in text", () => {
    // Review, round 3: three spaces, and neither its repo path nor its path under the
    // root (`runbooks/a b c d/secret.md`) is in the text.
    const text = "See a b c d/secret.md before you start";
    expect(leaks(text, FROM, repo, LOCAL_IDENTITY)).not.toEqual([]);
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });

  it("reads a path with spaces wrapped at one of them as a reader does: whole", () => {
    // A soft line break renders as a space, in a paragraph, a quote or a code span.
    for (const [text, out] of [
      ["See a b\nc d/secret.md first", `${RESTRICTED}\n${RESTRICTED}`],
      ["> See a b\n> c d/secret.md first", `> ${RESTRICTED}\n> ${RESTRICTED}`],
      ["Run `cat a b c\nd/secret.md` first", `${RESTRICTED}\n${RESTRICTED}`],
      // The same through the full reader, which an `&` anywhere in the text selects.
      ["See a b\nc d/secret.md &amp; more", `${RESTRICTED}\n${RESTRICTED}`],
    ]) expect(redactLinks(text!, FROM, repo, LOCAL_IDENTITY)).toBe(out);
  });

  it("reads a non-ASCII name broken across lines as one, in text with nothing to decode", () => {
    const text = '<a href="../security/日\n本.md">x</a>';
    expect(leaks(text, FROM, repo, LOCAL_IDENTITY)).not.toEqual([]);
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(`${RESTRICTED}\n${RESTRICTED}`);
  });

  it("reads a path from right after a curly quote or a no-break space", () => {
    for (const text of ["see \u201c../team-secret.md\u201d now", "see\u00a0../team-secret.md now"]) expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(RESTRICTED);
  });
});

describe("link redaction: what goes", () => {
  it("a common link alone, in place", () => {
    expect(redactLinks(`before [x](${R}) after`, FROM, repo, LOCAL_IDENTITY)).toBe(`before ${RESTRICTED} after`);
  });

  it("a line in another form whole, keeping its quote and list markers", () => {
    const text = `first line\n> - see [a [b] c](${R}) and more\nlast line`;
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(`first line\n> - ${RESTRICTED}\nlast line`);
  });

  it("every line a value spans", () => {
    expect(redactLinks(`<a href="../security/rotate-db-\ncredentials.md">x</a>\nnext`, FROM, repo, LOCAL_IDENTITY)).toBe(`${RESTRICTED}\n${RESTRICTED}\nnext`);
  });

  // The sweep reads back from a hidden page's name to where a reference could start, words
  // back and over lines joined, and took every line from there: from the top of the text, in
  // the joined view (`# TIntro.See …`). No reference a reader resolves spans two blocks, so
  // it takes lines from the name's own block only.
  it.each([
    ["the repo path in text", "See knowledge/security/rotate-db-credentials.md now."],
    ["the path under the root in text", "See security/rotate-db-credentials.md now."],
    ["a relative path in text", "See ../security/rotate-db-credentials.md now."],
    ["a bare GitHub URL", "See https://github.com/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md now."],
    ["an autolink", "See <https://github.com/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md> now."],
  ])("no line of a block above the name's: %s", (_name, line) => {
    const acme = loadRepo(ACME);
    const alice: Identity = { mode: "github", login: "alice", teams: new Set(["platform"]), repoAccess: true, canWrite: true };
    const from = "knowledge/runbooks/deploy-production.md";
    const text = `# T\n\nIntro.\n\n${line}\n\nAfter.`;
    expect(leaks(text, from, acme, alice), "the case reaches the hidden page").not.toEqual([]);
    expect(redactLinks(text, from, acme, alice)).toBe(`# T\n\nIntro.\n\n${RESTRICTED}\n\nAfter.`);
    // A heading right above is a block of its own, as are the other items of a list and a
    // quote's earlier paragraph.
    expect(redactLinks(`# T\n${line}\nAfter.`, from, acme, alice)).toBe(`# T\n${RESTRICTED}\nAfter.`);
    expect(redactLinks(`- one\n- two\n- ${line}`, from, acme, alice)).toBe(`- one\n- two\n- ${RESTRICTED}`);
    expect(redactLinks(`> quoted\n>\n> ${line}`, from, acme, alice)).toBe(`> quoted\n>\n> ${RESTRICTED}`);
  });

  // Codex, on this change: CommonMark ends a line at a lone carriage return too, the sweep
  // only at `\n`, so the first line of a block came out a line late, inside the label. A
  // label hunt with line endings mixed found a reference's lines from CommonMark's positions
  // were others, too. With one, the sweep takes the lines it took before the clamp: since
  // main read each lone `\r` as a line's end, every line from the top.
  it.each([
    ["a lone carriage return above the block", `Intro.\r\r\n[Secret\n[page]](${R})`, `${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`],
    ["a reference whose definition went, in a quote", `> Intro.\r\n> \n> [Secret\r> \\[x][]\r\n> \n> [Secret\r> \\[x]: ${R}`, `> ${RESTRICTED}\n> ${RESTRICTED}\n> ${RESTRICTED}\n> ${RESTRICTED}\n> ${RESTRICTED}`],
    // Its whole block, where the label's tokens can't be read: CommonMark's positions read
    // as the sweep's lines took another block (on main too, which read the tokens).
    ["a reference whose tokens can't be read, in a quote", `> > Intro.\r> > \r\n> > [Secret \\[x][ref]\n> > \r> > [ref]: ${R}`, `> > ${RESTRICTED}\n> > ${RESTRICTED}\n> > ${RESTRICTED}`],
    // Every definition of a label that goes, one past a lone `\r` too (fallback self-review:
    // it read a line's start at `\n` only).
    ["another definition of the label, past one", `[Secret][ref]\n\n[ref]: ${R}\nNote.\r\r[ref]: ../glossary.md`, `${RESTRICTED}\n\n${RESTRICTED}\n${RESTRICTED}`],
  ])("every line it took before, with a lone carriage return: %s", (_name, text, redacted) => {
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(labelsLeft(text, out, FROM, repo, LOCAL_IDENTITY)).toEqual([]);
    expect(out).toBe(redacted);
  });

  // Fallback self-review, on this change: a browser reads a tag across CommonMark's blocks. An
  // HTML block ends at a blank line with its tag or quote still open, and a paragraph's `'`
  // (CommonMark escapes `"`, not `'`) closes it: the image's alt stands blocks above its src,
  // and with the src gone it shows. Inline raw HTML can leave one open too: a browser ends a
  // processing instruction, CDATA or a comment sooner than CommonMark. Below raw HTML the
  // lines go from its block, or as before; above it, CommonMark's output leaves no tag open.
  // (Main takes the tag's lines past the name too, a browser reading it on.)
  it.each([
    ["an image's alt in an HTML block, its src in a paragraph", `<div><img alt='Secret:\nvault-root-token\n\n' src='${R}'\n' title='x'`, `${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same, the src wrapped", `<div><img alt='Secret:\nvault-root-token\n\n' src='../security/rotate-db-\ncredentials.md'\n' title='x'`, `${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same, a paragraph between, prose above", `Intro.\n\n<div><img alt='Secret\n\nmore\n\n' src='${R}'\n' title='x'`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`],
    ["a processing instruction's block", `Intro.\n\n<?x>\n<img alt='Secret ?>\n\n' src='${R}'\n' x='y'`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`],
    ["an inline processing instruction", `Intro.\n\nx <?a> <img alt='Secret ?>\n\n' src='${R}'\n' x='y'`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n' x='y'`],
    ["inline CDATA", `Intro.\n\nx <![CDATA[ > <img alt='Secret ]]>\n\n' src='${R}'\n' x='y'`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n' x='y'`],
    ["an inline comment a browser ends at `--!>`", `Intro.\n\nx <!-- a --!> <img alt='Secret -->\n\n' src='${R}'\n' x='y'`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n' x='y'`],
  ])("a tag a browser reads across blocks: %s", (_name, text, redacted) => {
    // `leaks` reads a raw HTML node's attributes on their own, so it doesn't see this tag.
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out).not.toMatch(/Secret/);
    expect(out).toBe(redacted);
  });

  it("every line it took before, past a block where the pass in place replaced a link", () => {
    // That pass replaces some links from a `[` inside their label (one in a code span),
    // leaving the label's start; main's sweep took it from a hidden name in a block below.
    // Across a block holding a placeholder, it still does.
    const text = `[Secret\n\`[\` x][ref]\n\n[ref]: ${R}\n${R}`;
    expect(labelsLeft(text, redactLinks(text, FROM, repo, LOCAL_IDENTITY), FROM, repo, LOCAL_IDENTITY)).toEqual([]);
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).not.toMatch(/Secret/);
  });

  it("every line it took before, below where the pass in place changed the text", () => {
    // ACL fuzz, seed 1: that pass blanked a definition (its title on the next line), the
    // `<img>` after it opened an HTML block, and the reference under it read as raw HTML; main's
    // sweep took it from the hidden URL below. Below any change of that pass, it still does.
    const text = `[ref]\n\n[ref]: ./security/rotate-db-credentials.md\n  'title'\n<img src="x.png" alt="x">\n[a\\]b]\n\n[A\\]B]: https://github.com/acme/knowledge/blob/main/knowledge/security/rotate-db-credentials.md`;
    expect(labelsLeft(text, redactLinks(text, "knowledge/index.md", repo, LOCAL_IDENTITY), "knowledge/index.md", repo, LOCAL_IDENTITY)).toEqual([]);
  });

  // The sweep found a reference's lines by tokens it put in the text unchecked; one before
  // CDATA's own `[` broke `<![CDATA[` and the code spans after it paired anew, so it took the
  // wrong lines, and main covered the label's first only from the definition below. Its
  // tokens must now change nothing CommonMark reads; where they do, a reference takes its
  // whole block. (Design notes: Codex's eleventh and twelfth rounds on a fuller fix.)
  it.each([
    ["a full reference", `> [Secret\n> x<![CDATA[a][ref]\`]]>\n> \`[\`][ref]\n>\n> [ref]: ${R}`],
    ["the same as an image", `> ![Secret\n> x<![CDATA[a][ref]\`]]>\n> \`[\`][ref]\n>\n> [ref]: ${R}`],
    ["the same, a label and a colon in the CDATA", `> [Secret\n> x<![CDATA[a][ref]:\`]]>\n> \`[\`][ref]\n>\n> [ref]: ${R}`],
  ])("a reference whose label the sweep's tokens would read anew: %s", (_name, text) => {
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(labelsLeft(text, out, FROM, repo, LOCAL_IDENTITY)).toEqual([]);
    expect(out).not.toMatch(/Secret/);
  });

  it("a reference after an escaped `!`, which makes no image: its token after the `!`", () => {
    // Before an escaped `!`, the token would split the escape, and the text read anew: the
    // whole block would go.
    const text = `> First.\n> See \\![x][ref] here.\n> Last.\n>\n> [ref]: ${R}`;
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(`> First.\n> ${RESTRICTED}\n> Last.\n>\n> ${RESTRICTED}`);
  });

  it("every line it took before, within a block a blank line doesn't end", () => {
    // A value broken across a blank line in a `<pre>` block reads whole to a browser, and a
    // fence holds its blank lines: in the block, the lines go as they did.
    const pre = `<pre>\n<a href="../security/rotate-db-\n\ncredentials.md">x</a>\n</pre>`;
    expect(redactLinks(pre, FROM, repo, LOCAL_IDENTITY)).toBe(`${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n</pre>`);
    const fence = "```\nrun this\n\ncat knowledge/security/rotate-db-credentials.md\n```";
    expect(redactLinks(fence, FROM, repo, LOCAL_IDENTITY)).toBe(`${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n\`\`\``);
  });

  // A line the sweep takes that opened its block (a heading, a fence, an HTML block, a
  // setext heading's text) leaves its placeholder to the block above: read again, what's left
  // must not reach a hidden page, nor show a reference's text whose definition went.
  it.each([
    ["an ATX heading under a paragraph", `Intro [Secret\n# Heading ${R}\nmore](${R})`],
    ["a fence opener", `Intro [Secret\n\`\`\`${R}\ncode\n\`\`\`\n](${R})`],
    ["an HTML block's first line", `Intro [Secret\n\n<div title="${R}">\ny](${R})\n</div>`],
    ["a setext heading's text", `Intro.\n\nTitle ${R}\n===\n[Secret](${R})`],
    ["a reference's line after a heading", `[ref]: ${R}\n\nIntro [Secret\n# Heading\n][ref]`],
  ])("what's left of a block whose first line went: %s", (_name, text) => {
    expect(leaks(text, FROM, repo, LOCAL_IDENTITY), "the case reaches the hidden page").not.toEqual([]);
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect([...leaks(out, FROM, repo, LOCAL_IDENTITY), ...labelsLeft(text, out, FROM, repo, LOCAL_IDENTITY)]).toEqual([]);
  });

  // ACL fuzz, seed 85 (routes): left blank, a definition's line ended its paragraph, the
  // `<img>` after it started an HTML block, and the reference below, to the definition
  // taken, was raw HTML to the sweep but not to a reader. Its text holds a code span's `]`,
  // which the pass in place can't read past.
  const IMG = '<img src="../glossary.md" alt="x">';
  it.each([
    ["a reference whose text holds a code span's `]`", `[ref]: ${R}\n${IMG}\n[first \`]\` y][ref]`, `${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same in a quote, across lines", `[ref]: ${R}\n${IMG}\n> [first \`]\`\n> y][ref]`, `${RESTRICTED}\n${IMG}\n> ${RESTRICTED}\n> ${RESTRICTED}`],
    ["the same as an image", `[ref]: ${R}\n${IMG}\n> ![first \`]\`\n> y][ref]`, `${RESTRICTED}\n${IMG}\n> ${RESTRICTED}\n> ${RESTRICTED}`],
    ["the same after a title on the next line, in a nested quote", `[ref]: ${R}\n  'title'\n${IMG}\n> > ![first \`]\`\n> > y][ref]`, `${RESTRICTED}\n${IMG}\n> > ${RESTRICTED}\n> > ${RESTRICTED}`],
  ])("a definition whose paragraph goes on keeps it going, so what follows reads as before: %s", (_name, text, redacted) => {
    expect(leaks(text, FROM, repo, LOCAL_IDENTITY), "the case reaches the hidden page").not.toEqual([]);
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect([...leaks(out, FROM, repo, LOCAL_IDENTITY), ...labelsLeft(text, out, FROM, repo, LOCAL_IDENTITY)]).toEqual([]);
    expect(out).toBe(redacted);
  });

  // Under a setext-shaped line, the placeholder would make a heading, and the `<img>` after
  // it would start an HTML block all the same. (The oracle can't judge these: commonmark.js
  // reads a definition before such a line first, so the oracle's probe doesn't win.)
  const REF = "[Rotation `]` y][ref]";
  it.each([
    ["`=`, left blank: it stays text, the paragraph's first line", [`[ref]: ${R}`, "=", IMG, REF].join("\n"), `\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}`],
    // There the reference was raw HTML, and no link, to begin with.
    ["`---`, left blank: a thematic break, as it was", [`[ref]: ${R}`, "---", IMG, REF].join("\n"), ["", "---", IMG, REF].join("\n")],
    // Blank, a lone `-` starts an empty list item; after the placeholder it underlines.
    ["a lone `-`, which goes with it", [`[ref]: ${R}`, "-", IMG, REF].join("\n"), Array(4).fill(RESTRICTED).join("\n")],
    ["a lone `-` and a space, in CRLF text", [`[ref]: ${R}`, "- ", IMG, REF].join("\r\n"), Array(4).fill(RESTRICTED).join("\n")],
  ])("a definition over a setext-shaped line: %s", (_name, text, redacted) => {
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(redacted);
  });

  // The pass in place replaced a link from a `[` a code span, tag or escape holds, keeping the
  // label before it (`[Secret`): main did, unless a hidden path below took the lines too. Such
  // a link's whole block goes now. CommonMark says where each link starts (`inPlaceAt`).
  it.each([
    ["a link read from a `[` in an attribute", `Intro.\n\n[Secret\n<span title="["> page](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same on one line", `Intro.\n\n[Secret <span title="["> page](${R}) after`, `Intro.\n\n${RESTRICTED}`],
    ["a link read from a `[` in a code span", `Intro.\n\n[Secret\n\`[\` x](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same as an image", `Intro.\n\n![Secret \`[\` x](${R})`, `Intro.\n\n${RESTRICTED}`],
    ["a full reference read from a `[` in a code span", `Intro.\n\n[Secret\n\`[\` x][ref]\n\n[ref]: ${R}`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n\n`],
    ["a shortcut reference read from a `[` in a code span", `Intro.\n\n[Secret \`[\`][ref] and more\n\n[ref]: ${R}`, `Intro.\n\n${RESTRICTED}\n\n`],
    // A quoted value's `>` doesn't end its tag, and in a code span a `\` escapes nothing
    // (``\` `` is a whole span, so the next one's `[` is the next span's).
    ["a `[` after a quoted `>` in an attribute", `Intro.\n\n[Secret\n<span title=">["> page](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same, a full reference", `Intro.\n\n[Secret\n<span title='>['> page][ref]\n\n[ref]: ${R}`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n\n`],
    ["a `[` in a code span after one ending in `\\`", `Intro.\n\n[Secret\n\`\\\` \`[\` page](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same with double backticks, a full reference", `Intro.\n\n[Secret\n\`\`\\\`\` \`\`[\`\` page][ref]\n\n[ref]: ${R}`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n\n`],
    // `<a ` and a backtick is no tag, so the backtick opens a code span holding the `[`; and a
    // backtick inside a valid tag is literal, so the code span after it holds one.
    ["a code span after what only looks like a tag", `Intro.\n\n[Secret\n<a \`>[\` x](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same, a full reference", `Intro.\n\n[Secret\n<a \`>[\` x][ref]\n\n[ref]: ${R}`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n\n`],
    ["a code span after a tag whose attribute holds a backtick", `Intro.\n\n[Secret <span title="\`">\n\`[\` x](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["the same after a comment holding one, as an image", `Intro.\n\n![Secret <!-- \` -->\n\`[\` x](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["a `[` after an escaped one", `Intro.\n\n[Secret \\[x](${R})`, `Intro.\n\n${RESTRICTED}`],
    // A token before CDATA's own `[` breaks `<![CDATA[`, and the code spans after it pair
    // anew. Where the tokens change what CommonMark renders, none is trusted.
    ["a link the tokens would read anew", `Intro.\n\n[Secret <![CDATA[a](${R}) \` ]]>\n\`[\` x](${R})`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}`],
    ["a full reference the tokens would read anew", `Intro.\n\n[Secret\nx<![CDATA[a][ref]\`]]>\n\`[\`][ref]\n\n[ref]: ${R}`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n\n`],
    ["the same as an image", `Intro.\n\n![Secret\nx<![CDATA[a][ref]\`]]>\n\`[\`][ref]\n\n[ref]: ${R}`, `Intro.\n\n${RESTRICTED}\n${RESTRICTED}\n${RESTRICTED}\n\n`],
  ])("every line of a link whose `[` the pass in place can't take it from: %s", (_name, text, redacted) => {
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect(out).toBe(redacted);
  });

  it("the oracle sees an inline link's text left, and no word the page shows elsewhere", () => {
    // What main left of a link it replaced from a code span's `[`.
    const text = `Intro.\n\n[Secret \`[\` x](${R})`;
    expect(labelsLeft(text, `Intro.\n\n[Secret \`${RESTRICTED}`, FROM, repo, LOCAL_IDENTITY)).toEqual(['a hidden link\'s text shows: "Secret"']);
    // A word of the label the page shows outside it, as often as it did, isn't the label's.
    const shared = `See Secret.\n\n[Secret](${R})`;
    expect(labelsLeft(shared, `See Secret.\n\n${RESTRICTED}`, FROM, repo, LOCAL_IDENTITY)).toEqual([]);
    expect(labelsLeft(shared, `See Secret.\n\n[Secret]`, FROM, repo, LOCAL_IDENTITY)).toEqual(['a hidden link\'s text shows: "Secret"']);
  });

  // ACL fuzz, seed 73 (paths), once the oracle read a link's text: the pass in place read no
  // parenthesis in a destination, so it replaced this one to `(old)`'s `)` and left the rest,
  // its title too. CommonMark's destination holds balanced parentheses.
  it.each([
    ["a destination with parentheses, and a title", '[see then](&#46%2E\\security\\on%20call%20(old)&#46md "then")', RESTRICTED],
    ["the same, its rest naming a page", "[see](../security/on%20call%20(old).md) now", `${RESTRICTED} now`],
    // Code review: one the paired reading can't read (an escaped parenthesis, or two deep)
    // went to the sweep, which takes a link's lines from its destination, not its text.
    ["an escaped parenthesis, the text on two lines", "![Sensitive\nmany words in a row Label](../security/rotate-db-credentials.md#foo\\()", RESTRICTED],
    ["the same, a link", "[Sensitive\nmany words in a row Label](../security/rotate-db-credentials.md#foo\\()", RESTRICTED],
  ])("a link whose destination holds parentheses goes whole: %s", (_name, text, redacted) => {
    const nobody: Identity = { mode: "github", login: "x", teams: new Set(), repoAccess: true, canWrite: true };
    const from = "knowledge/runbooks/rollback-deploy.md";
    expect(leaks(text, from, repo, nobody), "the case reaches the hidden page").not.toEqual([]);
    expect(redactLinks(text, from, repo, nobody)).toBe(redacted);
  });

  // CommonMark reads no link in code or raw HTML, but main replaced these in place, and still
  // does: one wholly outside any link, an escaped one too.
  it.each([
    ["a full reference in a code span", `[ref]: ${R}\n\n\`[Rotation Policy][ref]\``, `\n\n\`${RESTRICTED}\``],
    ["shortcut and full references in code spans in prose", `[ref]: ${R}\n\nSee \`[ref]\` and \`[Text][ref]\` here.`, `\n\nSee \`${RESTRICTED}\` and \`${RESTRICTED}\` here.`],
    ["a full reference in indented code", `[ref]: ${R}\n\n    [Text][ref]`, `\n\n    ${RESTRICTED}`],
    ["a full reference in an HTML block", `[ref]: ${R}\n\n<div>\n[Text][ref]\n</div>`, `\n\n<div>\n${RESTRICTED}\n</div>`],
    ["an inline link in a code span", `\`[x](${R})\` and more`, `\`${RESTRICTED}\` and more`],
    ["an inline link in an HTML block", `<div>\n[x](${R})\n</div>`, `<div>\n${RESTRICTED}\n</div>`],
    ["an escaped link", `See \\[x](${R}) here.\n\n[y](${R}) too.`, `See \\${RESTRICTED} here.\n\n${RESTRICTED} too.`],
    // A reference image's token goes before its `!`: between them it reads as a link.
    ["a reference image beside a full reference", `[ref]: ${R}\n\nSee ![x][ref] here and [y][ref] too.`, `\n\nSee !${RESTRICTED} here and ${RESTRICTED} too.`],
    ["an escaped `!` before a full reference", `[ref]: ${R}\n\nSee \\![x][ref] and [y][ref] here.`, `\n\nSee \\!${RESTRICTED} and ${RESTRICTED} here.`],
    ["a link after a closed code span and tag", `Use \`foo\` and <b>this</b>, then [x](${R}) and on.`, `Use \`foo\` and <b>this</b>, then ${RESTRICTED} and on.`],
  ])("in place, as on main: %s", (_name, text, redacted) => {
    expect(redactLinks(text, FROM, repo, LOCAL_IDENTITY)).toBe(redacted);
  });

  // CommonMark ends a line at `\r\n` and a lone `\r` too; the sweep's lines ended only at
  // `\n`, so a destination after either went unread (110 of 40,000 fuzz texts with mixed line
  // endings, and in CRLF text a destination on the line after its `]:` or `](`).
  const NOT_LOADED = "../security/not-loaded.md";
  it.each([
    ["a definition's destination after a lone `\\r`", `[ref]\r\n\n[ref]:\r${NOT_LOADED}`, `${RESTRICTED}\n\n${RESTRICTED}`],
    ["an inline link's, in a quote", `> [the bravo](\r> ${NOT_LOADED}\r\n> )`, `> ${RESTRICTED}\n> )`],
    ["a definition's destination after `\\r\\n`", `[ref]\r\n\r\n[ref]:\r\n${NOT_LOADED}`, `${RESTRICTED}\n\r\n${RESTRICTED}\n${RESTRICTED}`],
    ["an inline link's, in a quote", `> [the see](\r\n> ${NOT_LOADED}\r\n> )`, `> ${RESTRICTED}\n> ${RESTRICTED}\n> )`],
    // And the reference under a definition and a setext-shaped line, each line ending in one.
    ["a reference under `=` and an image", [`[ref]: ${R}`, "=", IMG, "[Rotation `]` y][ref]"].join("\r"), RESTRICTED],
    ["the same under `--`", [`[ref]: ${R}`, "--", IMG, "[Rotation `]` y][ref]"].join("\r"), RESTRICTED],
  ])("lines ending in `\\r\\n` or a lone `\\r`, read as CommonMark ends them: %s", (_name, text, redacted) => {
    expect(leaks(text, FROM, repo, LOCAL_IDENTITY), "the case reaches the hidden page").not.toEqual([]);
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect([...leaks(out, FROM, repo, LOCAL_IDENTITY), ...labelsLeft(text, out, FROM, repo, LOCAL_IDENTITY)]).toEqual([]);
    expect(out).toBe(redacted);
  });

  // Codex, round 6: the next line's definition was read on that line alone, so one whose label
  // wraps got the placeholder above it, which made it no definition, and its label stayed.
  // Round 10: and one indented four spaces, which a definition's paragraph still holds.
  it.each([
    ["one whose label wraps", `[ref]: ${R}\n[Secret\nTitle]: ${R}\n\n[Secret Title]`],
    ["one indented four spaces, then one whose label wraps", `[ref]: ${R}\n    [v]: https://example.com\n[Secret\nTitle]: ${R}\n\n[Secret Title]`],
  ])("a definition before another leaves no line, so the rest still define: %s", (_name, text) => {
    expect(leaks(text, FROM, repo, LOCAL_IDENTITY), "the case reaches the hidden page").not.toEqual([]);
    const out = redactLinks(text, FROM, repo, LOCAL_IDENTITY);
    expect([...leaks(out, FROM, repo, LOCAL_IDENTITY), ...labelsLeft(text, out, FROM, repo, LOCAL_IDENTITY)]).toEqual([]);
    expect(out).not.toMatch(/Secret|Title/);
  });

  it("a definition before a blank line, another definition or the end still leaves no line", () => {
    const visible = "[v]: ../glossary.md";
    expect(redactLinks(`[x]: ${R}\n${visible}\n\n[x] and [v]`, FROM, repo, LOCAL_IDENTITY)).toBe(`\n${visible}\n\n${RESTRICTED} and [v]`);
    expect(redactLinks(`[x]: ${R}\n\nafter`, FROM, repo, LOCAL_IDENTITY)).toBe("\n\nafter");
    expect(redactLinks(`[x]: ${R}\r\n  \r\nafter`, FROM, repo, LOCAL_IDENTITY)).toBe("\r\n  \r\nafter");
    expect(redactLinks(`text\n\n[x]: ${R}`, FROM, repo, LOCAL_IDENTITY)).toBe("text\n\n");
  });
});

// The page view draws a `<br>`, as GitHub does: what a break ends, or starts, stands on a line of its
// own. Read only as dropped, `one<br>security/**x**.md` was the path `onesecurity/x.md`, no page's.
describe("link redaction: a line break written as HTML", () => {
  const nina = FUZZ_IDENTITIES[1]!;
  const sam = FUZZ_IDENTITIES[3]!;
  const P = "security/**rotate**-db-credentials.md";
  const routes = routeRepo();
  afterAll(routes.cleanup);
  const PATHS: [string, string][] = [
    ["a path a break starts, cut up by marks", `one<br>${P}`],
    ["the same before another", `one<br>${P}<br>two`],
    ["closed", `one<br/>${P}`],
    ["in capitals, with a space", `one<BR />${P}`],
    ["cut up by tags", "one<br>security/<b>rotate</b>-db-credentials.md"],
    ["cut up by a link", "one<br>security/[rotate](#x)-db-credentials.md"],
    ["marks around the break", "**one<br>security/rotate**-db-credentials.md"],
    ["a mark that opens right before it", "**<br>security/rot**ate-db-credentials.md"],
    ["with an attribute, as GitHub draws one", `one<br class="x">${P}`],
    ["an end tag, which a browser breaks the line at too", `one</br>${P}`],
    ["in a table's cell", `| one<br>${P} | two |`],
    ["in a summary, where it shows as a space", `<summary>one<br>security/<b>rotate</b>-db-credentials.md</summary>`],
    ["a name with a space, drawn over two lines at it", "one<br>knowledge/security/on<br>call (old).md"],
    ["over two lines", "Runbook<br>security/<br>rotate-db-credentials.md"],
    ["with a line's end in the tag", "one<br\n>security/**rotate**-db-credentials.md"],
    ["over four", "Runbook<br>security/<br>rotate-<br>db-<br>credentials.md<br>then"],
    ["over two, cut up by marks", "Runbook<br>**secu**rity/<br>rotate-~~db~~-credentials.md"],
    ["a mark longer than the sweep pairs", `one<br>**${"word ".repeat(60)}end<br>secu**rity/rotate-db-credentials.md`],
    ["over a break on each of two lines, with words after both", "one<br>**security**/on<br>two\nthree<br>security/**rotate**-db-credentials.md<br>four"],
    ["over a break, then a line's end at a space", "one<br>security/on\n**call** (old).md"],
  ];
  it.each(PATHS)("%s", (_what, line) => {
    const out = redactLinks(`Before.\n\n${line}\n\nAfter.`, FROM, repo, nina);
    expect(out.startsWith("Before.\n\n")).toBe(true);
    expect(out).toContain(RESTRICTED);
    expect(out).toMatch(/\n\nAfter\.$/);
    expect(out).not.toMatch(/rot|call/);
    // Someone who can see the page sees the line.
    expect(redactLinks(line, FROM, repo, sam)).toBe(line);
  });

  // An address ends where its line does, too: glued to the word after, it was another route.
  const S = "https://docs.example.com/docs";
  const ROUTES: [string, string][] = [
    ["a break after it", `${S}/**broken**-route<br>two`],
    ["one before and one after (the page content fuzz, seed 1)", `one<br/>![${S}/br](#x)oken-route<BR />two`],
    ["one after, right where a link's text ends (the same)", `- ![${S}/s](#x)ecurity<br>zulu then`],
    ["with no scheme", "one<br>docs.example.com/docs/**broken**-route<br>two"],
    ["over two lines", `one<br>${S}/<br>broken-route<br>two`],
    ["over two, cut up by marks", `one<br>${S}/**bro**<br>ken-route<br>two`],
    ["to a file on GitHub that is no page", "one<br>https://github.com/acme/knowledge/blob/main/knowledge/<br>gone/**x**.md<br>two"],
  ];
  it.each(ROUTES)("an address: %s", (_what, line) => {
    expect(redactLinks(`Before.\n\n${line}\n\nAfter.`, "knowledge/guides/setup.md", routes.repo, nina)).toMatch(/^Before\.\n\n(?:- )?\[restricted page\]\n\nAfter\.$/);
  });

  it("is read as dropped too, as before: a path or an address it stands inside", () => {
    for (const line of ["knowledge/secu<br>rity/rotate-db-credentials.md", "../security/rotate-<br>db-<br>cre<br>den<br>ti<br>als.md"]) expect(redactLinks(line, FROM, repo, nina), line).toBe(RESTRICTED);
    expect(redactLinks(`${S}/bro<br>ken-<br>route`, "knowledge/guides/setup.md", routes.repo, nina)).toBe(RESTRICTED);
  });

  it("keeps breaks between visible pages, other words, and paths that only touch a hidden one's", () => {
    for (const line of ['one<span title="<br>">security/**rotate**</span>-db-credentials.md', "| one<br>two<BR/>three<br />four | runbooks/deploy-legacy.md<br>**now** |", "Rotate<br>**security** keys<br>rotate-db", `\`a<br>b\` and **c**<br>${S}/guides/intro<br>d`]) expect(redactLinks(line, FROM, repo, nina), line).toBe(line);
    for (const line of [`one<br>${S}/guides/**intro**<br>two`, `one<br>${S}/<br>guides/intro<br>two`]) expect(redactLinks(line, "knowledge/guides/setup.md", routes.repo, nina), line).toBe(line);
  });
});

// A path typed in a cell hides its own row, and no more. The words before a path are read with it, for a
// folder with spaces in its name, and in a table those were the row above's, or the delimiter row's: with
// that gone, no reader saw a table.
describe("link redaction: a path typed in a table's row", () => {
  const nina = FUZZ_IDENTITIES[1]!;
  const P = "security/rotate-db-credentials.md";
  const read = (text: string) => redactLinks(text, FROM, repo, nina);
  const H = "| Page | Note |\n| --- | --- |";
  const GONE = `| ${RESTRICTED} |`;
  const CASES: [string, string, string][] = [
    ["the first cell of a row", `${H}\n| one | a |\n| ${P} | b |\n| three | c |`, `${H}\n| one | a |\n${GONE}\n| three | c |`],
    ["the first cell of the first row", `${H}\n| ${P} | b |\n| three | c |`, `${H}\n${GONE}\n| three | c |`],
    ["another cell", `${H}\n| one | ${P} |\n| three | c |`, `${H}\n${GONE}\n| three | c |`],
    ["the header, which keeps its number of cells", `| ${P} | Note | More |\n|---|:-:|--:|\n| three | c | d |`, `| ${RESTRICTED} | | |\n|---|:-:|--:|\n| three | c | d |`],
    ["a header of one cell", `| ${P} |\n| --- |\n| three |`, `${GONE}\n| --- |\n| three |`],
    ["a header with a pipe in a cell", `| a \\| b | ${P} |\n| --- | --- |\n| three | c |`, `| ${RESTRICTED} | |\n| --- | --- |\n| three | c |`],
    ["a header right under a line", `Which pages there are.\n| ${P} | Note |\n| --- | --- |\n| three | c |`, `Which pages there are.\n| ${RESTRICTED} | |\n| --- | --- |\n| three | c |`],
    ["two rows, one after the other", `${H}\n| one | a |\n| ${P} | b |\n| ${P} | c |\n| four | d |`, `${H}\n| one | a |\n${GONE}\n${GONE}\n| four | d |`],
    ["a row in a quote", `> | Page | Note |\n> | --- | --- |\n> | one | a |\n> | ${P} | b |`, `> | Page | Note |\n> | --- | --- |\n> | one | a |\n> ${GONE}`],
    ["a row in a list", `1. | Page | Note |\n   | --- | --- |\n   | one | a |\n   | ${P} | b |`, `1. | Page | Note |\n   | --- | --- |\n   | one | a |\n   ${GONE}`],
    ["a header in a list", `- | ${P} | Note |\n  | --- | --- |\n  | one | a |`, `- | ${RESTRICTED} | |\n  | --- | --- |\n  | one | a |`],
    ["with a tab, and no space by its pipes", `|Page|Note|\n|---|---|\n|one|a|\n|\t${P}|b|`, `|Page|Note|\n|---|---|\n|one|a|\n${GONE}`],
    ["past a <br> in a row above, which no reader reads on from", `${H}\n| one<br>two | a<br/>b |\n| ${P} | b |`, `${H}\n| one<br>two | a<br/>b |\n${GONE}`],
    ["after a <br> in its own cell", `${H}\n| one | a |\n| two<br />${P} | b |`, `${H}\n| one | a |\n${GONE}`],
    ["under a link the first pass replaced", `See [HSM](../${P}).\n\n${H}\n| ${P} | b |\n| three | c |`, `See ${RESTRICTED}.\n\n${H}\n${GONE}\n| three | c |`],
    ["under a row with one", `${H}\n| [HSM](../${P}) | a |\n| ${P} | b |`, `${H}\n| ${RESTRICTED} | a |\n${GONE}`],
    ["lines that end with \\r\\n", `${H}\n| one | a |\n| ${P} | b |\n| three | c |`.replaceAll("\n", "\r\n"), `${`${H}\n| one | a |\n`.replaceAll("\n", "\r\n")}${GONE}\n| three | c |`],
  ];
  it.each(CASES)("%s", (_what, text, want) => {
    expect(read(text)).toBe(want);
    // Read again (an old version is, against the pages as they were then), nothing more goes.
    expect(read(want)).toBe(want);
    // The page view draws a table with as many rows as before.
    const rows = (t: string) => {
      let n = 0;
      const walker = parseGfm(t).walker();
      for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.onEnter === "<tr>") n++;
      return n;
    };
    expect(rows(want)).toBe(rows(text));
  });

  // Only where every reader sees a row. Elsewhere what went before still goes: the line above, with its words.
  const UNSURE: [string, string][] = [
    ["no table: no delimiter row", `| one | a |\n| ${P} | b |`],
    ["a delimiter row of another number of cells", `| Page | Note |\n| --- |\n| one | a |\n| ${P} | b |`],
    ["a delimiter row with something else in it", `| Page | Note |\n| --- | -x- |\n| one | a |\n| ${P} | b |`],
    ["a delimiter row no other reader takes", `| Page | Note |\n| --- | \u00a0--- |\n| one | a |\n| ${P} | b |`],
    ["a header whose cells two readers count otherwise", `| Page \\\\| x | Note |\n| --- | --- |\n| one | a |\n| ${P} | b |`],
    ["a header that ends with a space GitHub takes for a cell", `| Page | Note |\u00a0\n| --- | --- |\n| one | a |\n| ${P} | b |`],
    ["a delimiter row with no pipe before it", `| Page | Note |\n--- | ---\n| one | a |\n| ${P} | b |`],
    ["a row past a | alone, which ends the table on GitHub", `${H}\n|\n| one | a |\n| ${P} | b |`],
    ["a header of a | alone, which is none there", `|\n| - |\n| one |\n| ${P} |`],
    ["a header with no pipe before it", `Page | Note\n| --- | --- |\n| one | a |\n| ${P} | b |`],
    ["a row with no pipe before it, above", `${H}\none | a\n| ${P} | b |`],
    ["a row with none, below", `${H}\n| one | a |\n| ${P} | b |\nthree | c`],
    ["a row that isn't in the table's column", `${H}\n| one | a |\n  | ${P} | b |`],
    ["a row that isn't in the table's quote", `> | Page | Note |\n> | --- | --- |\n> | one | a |\n| ${P} | b |`],
    ["a table that isn't in the list item whose line is above it", `- text\n| Page | Note |\n| --- | --- |\n| one | a |\n| ${P} | b |`],
    ["code", `\`\`\`\n${H}\n| one | a |\n| ${P} | b |\n\`\`\``],
    ["raw HTML", `<div>\n${H}\n| one | a |\n| ${P} | b |\n</div>`],
    ["a tag above that a browser may read on from", `${H}\n| one | <b title="x">a</b> |\n| ${P} | b |`],
    ["a table past one that a block may have ended", `${H}\n| x | y |\n<div>\n\n${H}\n| one | a |\n| ${P} | b |`],
  ];
  it.each(UNSURE)("not where a reader may see none: %s", (_what, text) => {
    const out = read(text).split("\n");
    const at = text.split("\n").findIndex((l) => l.includes(P));
    // (A row that goes with it is still written as a row, where it's one to every reader.)
    for (const l of [at, at - 1]) expect(out[l]).toMatch(/^(?:> )?\s*(?:\[restricted page\]|\| \[restricted page\] \|)$/);
  });

  it("takes none in a text with a lone carriage return, which ends CommonMark's lines and not these", () => {
    const text = "| a | b |\n| - | - |\n| - | - |\n| x | y |";
    expect([...tableRows(text)]).toEqual([[0, 2], [2, 0], [3, 0]]);
    expect([...tableRows(`a\rb\n\n${text}`)]).toEqual([]);
  });

  it("every row it takes for one, the page view draws as one: random tables, and what looks like them", { timeout: 60_000 }, () => {
    const LINES = ["| a | b |", "| --- | --- |", "|---|:-:|", "| - |", "| a |", "a | b", "| a \\| b | c |", "|", "| <br> | x |", "", "- | a | b |", "  | --- | --- |", "  | c | d |", "> | a | b |", "> | --- | --- |", "> | c | d |", "    | a | b |", "    | --- | --- |", "---", "===", "```", "<div>", "Text", "2. x", "- x", "\t| a | b |", "   | a | b |", "   | --- | --- |", "[x]: y", "# T", "| a |\t| b |", "1. | a | b |"];
    const r = rng(7);
    let [sure, tables] = [0, 0];
    for (let i = 0; i < 20_000; i++) {
      const lines = Array.from({ length: 2 + Math.floor(r() * 7) }, () => LINES[Math.floor((r() < 0.5 ? r() * 0.4 : r()) * LINES.length)]!);
      const text = lines.join("\n");
      const rows = tableRows(text);
      if (!rows.size) continue;
      tables++;
      // Each line the page view draws as a row, and how many cells the header's has.
      const drawn = new Map<number, number>();
      const walker = parseGfm(text).walker();
      for (let e = walker.next(); e; e = walker.next()) {
        if (!e.entering || !e.node.onEnter?.includes("<table>")) continue;
        const first = e.node.sourcepos![0][0] - 1;
        const inner = e.node.walker();
        let at = first;
        for (let f = inner.next(); f && !(f.node === e.node && !f.entering); f = inner.next()) {
          if (!f.entering || f.node.onEnter !== "<tr>") continue;
          let cells = 0;
          for (let c = f.node.firstChild; c; c = c.next) cells++;
          drawn.set(at, at === first ? cells : 0);
          at += at === first ? 2 : 1;
        }
      }
      for (const [l, cells] of rows) {
        sure++;
        expect(drawn.get(l), `line ${l + 1} of\n${text}`).toBe(cells);
      }
    }
    expect(tables).toBeGreaterThan(300);
    expect(sure).toBeGreaterThan(800);
  });
});

describe("the sweep's own reading", () => {
  it("decodes exactly the named references that stand for ASCII, as the `entities` package does", () => {
    const named = createRequire(import.meta.url)("entities/lib/maps/entities.json") as Record<string, string>;
    const ascii = Object.entries(named)
      .filter(([, v]) => /[\x00-\x7f]/.test(v))
      .map(([k, v]) => [k, v.replace(/[^\x00-\x7f]/g, "\u001a")]);
    expect(ASCII_REFERENCES).toEqual(Object.fromEntries(ascii));
  });

  it("drops exactly the named references that stand for invisible characters, as the `entities` package says", () => {
    const named = createRequire(import.meta.url)("entities/lib/maps/entities.json") as Record<string, string>;
    const invisible = Object.entries(named).filter(([, v]) => [...v].every((c) => /\p{Cf}/u.test(c))).map(([k]) => k);
    expect([...INVISIBLE_REFERENCES].sort()).toEqual(invisible.sort());
  });

  it("reads a text with nothing to decode as it reads the same text decoded", () => {
    // Text with no `&`, `%` or `\` takes a faster path. Appending a line holding `&` forces
    // the full reading, and that line can name nothing (past a blank one, or it would go on a table's last row).
    const names = pageNames(repo, (p) => !canSee(p, LOCAL_IDENTITY));
    const r = rng(7);
    const targets = [...repo.pages.map((p) => p.path), ...repo.invalid.map((p) => p.path)];
    let named = 0;
    for (let i = 0; i < 1500; i++) {
      const from = repo.pages[Math.floor(r() * repo.pages.length)]!.path;
      const text = body(r, from, targets, "knowledge").replace(/[&%\\]/g, "");
      const fast = [...namingLines(text, from, names)];
      expect(fast, text).toEqual([...namingLines(`${text}\n\n&`, from, names)]);
      if (fast.length) named++;
    }
    expect(named).toBeGreaterThan(200);
  });

  it("reads an address a `<base>` resolves as its reader decodes it", () => {
    const seen = (dest: string) => {
      const views: string[] = [];
      linesWhere(`<base href="https://wiki.example/a%20b/">\n<a href="${dest}">x</a>`, (v) => (views.push(v), []));
      return views;
    };
    expect(seen("900")).toContain("https://wiki.example/a b/900");
    expect(seen("/pages/900")).toContain("https://wiki.example/pages/900");
  });

  it("reads each line every way it can be read, though it keeps what a line said", () => {
    // What each prose view says (it ends at a space, where the joined ones don't): a `{…}` where a character isn't
    // ASCII, for what stands there, and a `<…>` where one was percent-encoded.
    const views = new Set<string>();
    linesWhere("a\\~b\n%2A c&shy;d &ordfe", (_, cased, opaque, wide) => {
      views.add([...cased].map((c, k) => (c === "\u001a" ? `{${wide(k)}}` : opaque.includes(k) ? `<${c}>` : c)).join(""));
      return [];
    });
    expect([...views].filter((v) => v.endsWith(" ")).sort()).toEqual(
      [
        "a~b <*> c{\u00ad}d &ordfe ", // with CommonMark's escapes
        "a/~b <*> c{\u00ad}d &ordfe ", // and as raw HTML reads a `\`
        "a~b <*> cd &ordfe ", // as it shows
        "ab <*> cd &ordfe ", // and with no marks
        "a/b <*> cd &ordfe ", // or a `\` before one kept
        // Each with HTML's names that need no `;`.
        "a~b <*> c{\u00ad}d {\u00aa}e ",
        "a/~b <*> c{\u00ad}d {\u00aa}e ",
        "a~b <*> cd {\u00aa}e ",
        "ab <*> cd {\u00aa}e ",
        "a/b <*> cd {\u00aa}e ",
      ].sort(),
    );
  });
});

/**
 * The best of up to three runs of `run` on the hostile text and on the prose, taken in turns, on this thread's clock where Node has one (`bestInTurns`).
 * A hostile text that's a line over and over is read with each line its own too, up to 128 KB, and counts as the slower: the same line again is read once.
 */
function times(run: (text: string) => unknown, hostile: string, benign: string): [number, number] {
  const lines = hostile.split("\n");
  const own = hostile.length <= 128 * 1024 && new Set(lines).size < lines.length / 2 ? lines.map((l, i) => `${l} ${i}`).join("\n").slice(0, hostile.length) : null;
  const [prose, ...all] = bestInTurns(run, [numbered(benign), hostile, ...(own === null ? [] : [own])]) as number[];
  return [Math.max(...all), prose!];
}

describe("link redaction: input size", () => {
  const redact = (text: string) => redactLinks(text, FROM, repo, LOCAL_IDENTITY);
  const N = 64 * 1024;
  const fill = (unit: string) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
  const best = (text: string) => {
    let ms = Infinity;
    for (let i = 0; i < 3 && ms >= 50; i++) {
      const t0 = performance.now();
      redactLinks(text, FROM, repo, LOCAL_IDENTITY);
      ms = Math.min(ms, performance.now() - t0);
    }
    return ms;
  };
  it.each([
    ["hidden names everywhere", fill("index.md ")],
    ["hidden names with no space", fill("/index.md")],
    ["delimiters before a name", `${fill("a(")}../security/index.md`],
    ["delimiters between names", fill("a(index.md")],
    ["a long run before a name", `${fill("abcdefgh")}/index.md`],
    ["quotes before a name", `${fill("\"' <")}x/index.md`],
    ["quotes on every line", `${fill('"\n')}x/index.md`],
    ["references", fill("&#46;&period;%2E\\.")],
    ["encoded names", fill("&#47;index&#46;md")],
    ["names on every line in containers", fill("> - 1. index.md\n")],
    // Main's own link regexes scanned from each `[` to the end of the text: 1.1 s here.
    ["brackets that never close", fill("[a")],
    ["anchors that never close", fill('<a href="x">')],
    ["markup that never pairs", fill("*a _b `c ~d ")],
    ["a path cut up on every line, a _ in each block that may be a mark", fill("a_ _b knowledge/sec**urity_/x.md\n\n")],
    // A run of markers was retried at every shorter length: 1.7 s.
    ["a line of backticks", fill("`")],
    // commonmark.js's fence check read to the line's end once for each backtick of the run it
    // gave back: 1.8 s a parse.
    ["a line of backticks, then text and a backtick", `${fill("`")}x\``],
    // commonmark.js stripped a heading's closing sequence with a regex tried from each space of
    // the run: 5 s a parse.
    ["a heading line, then a run of spaces", `# a${fill(" ")}b`],
    ["a line of asterisks and tildes", fill("*~")],
    // Comments and the like are removed unbounded, so each must be found in linear time.
    ["comments that never close", fill("<!--a ")],
    ["processing instructions and declarations that never close", fill("<?a <!a ")],
    // Each ends sooner in a browser, so each looks for the one CommonMark end far away.
    ["comments a browser ends at `--!>`, closed at the end", `${fill("<!--a--!>")}-->`],
    ["processing instructions a browser ends at `>`, closed at the end", `${fill("<?a>")}?>`],
    ["CDATA a browser ends at `>`, closed at the end", `${fill("<![CDATA[]]a>")}]]>`],
    ["tags whose quoted values never close", fill('<a x="')],
    ["tags with many attributes that never close", fill("<a b c d e f g h ")],
    // Each level of a list asked whether the rest of its line was a thematic break (32 KB:
    // 2.5 s a parse), and each blank line walked every level held open (64 KB: 38 s).
    ["list markers nested on one line", `${fill("- ")}x`],
    ["list markers nested on one line, then text and a break", `${fill("- ")}x - - -`],
    ["blank lines after a list nested deep", `${"1. ".repeat(N / 6)}x${"\n".repeat(N / 2)}`],
    // Every place a destination stands is read, each through at most eight of the next of its kind.
    ["link destinations that never end", fill("](a")],
    ["link destinations whose parentheses never close", fill("](a(")],
    // commonmark.js scanned a destination that never closes again from every `](` after it,
    // and redaction parses the page several times over: 10 s here.
    ["inline links whose destinations never close", fill("[a](")],
    ["inline links whose destinations each open a parenthesis", fill("[a](b(")],
    ["inline links whose destinations each escape a parenthesis", fill("[a](\\(")],
    ["definitions that never end", fill("]:a")],
    // A title is read past the next opener: each ends at the next quote of its kind.
    ["titles that never close", fill("]:a '")],
    ["titles of each kind on the lines after", fill(']:a\n"\n](a\n\'\n]:a\n(\n')],
    ["titles closed by an escaped quote only", fill("](a '\\'")],
    ["angle destinations that never close", fill("](<a")],
    ["lone tags, each starting a raw HTML block", fill('<a href="x">\n')],
    ["values broken across lines in a raw HTML block", `<p>\n${fill('<a href="\n> ')}`],
    ["tags only a browser takes, in a raw HTML block", `<div>\n${fill('<a "x" href=y ')}`],
    // A GitHub URL into the repo is read once, and only so many ways.
    ["repo URLs run together", fill("https://github.com/acme/knowledge/")],
    ["repo hosts run together", fill("github.com:443/")],
    // Each srcdoc is read as a document of its own.
    ["iframes with a srcdoc each", fill('<iframe srcdoc="x <b>y</b>"></iframe>')],
    ["iframes with a srcdoc each, on one line in a quote", fill('> <iframe srcdoc="a&amp;b">')],
    // And nested: each level would read its document again.
    ["a srcdoc nested 40 deep", (() => {
      let doc = "x";
      for (let i = 0; i < 40; i++) doc = `<iframe srcdoc="${doc.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></iframe>`;
      return fill(`${doc}\n`);
    })()],
    ["a repo URL with the root in it at every step", `https://github.com/acme/knowledge/blob/${fill("knowledge/")}x.md`],
    ["a browser's tag whose quoted value never closes", `<div>\n<a href="${fill("<b ")}`],
    // An anchor's or link's text read for the elements its `</a>` can't reach past: each asked of
    // one stack, in constant time.
    ["anchors holding elements, some closed, in one HTML block", `<div>\n${fill('<a href="https://example.com/x"><div><p><section></section></a>\n')}`],
    ["elements never closed, an anchor in each, one `</a>` at the end", `<div>\n${fill('<div><a href="https://example.com/x">')}</a>`],
    ["links holding elements, each `[` unsure, in one paragraph", fill("[a `]` <div><table> b](https://example.com/x) ")],
    // Each link start asked whether it renders, at once: in code, in images, none at all.
    ["links an anchor's text runs past, in code and images", `<a href="https://example.com/x">${fill("`<https://example.com>` ![[x](y)](z) [a](b c d) ")}</a>`],
    // Past an image whose alt text a quote breaks, every URL attribute as written, at any depth:
    // quoted values of a kind apart, bare ones to the next name.
    ["tags in values after an image a quote breaks", `![x<b title='"'>](y) ${fill("<span title='<a href=x><i title=\"<a href=y>")}</a>`],
    ["bare URL attributes run together after an image a quote breaks", `![x<b c='" x='>](y) ${fill("href=/")}`],
    ["URL attributes in quotes of each kind after an image a quote breaks", `![x<b c='" x='>](y) ${fill(`href='<a href="`)}`],
    // Each such attribute, and each link there, read to the end: on a line of its own, each.
    ["URL attributes on every line after an image a quote breaks", `![x<b c='" x='>](https://example.com/y) ${fill("href=a\n")}`],
    ["links on every line after an image a quote breaks", `![x<b c='" x='>](https://example.com/y) ${fill("[x](a)\n")}`],
    // Comments and processing instructions an HTML block opens, each read across the blocks after.
    ["comments and processing instructions opened in HTML blocks, with tags after", `<div>\n${fill("<!-- <? <a href=x></div>\n\n")}</a>`],
  ])("%s, at 64 KB: under 250 ms, or within 10× of prose", (what, text) => {
    // A check for superlinear time, not for constant factors: with the reach cap lifted
    // and nothing memoized these take minutes. Below 250 ms the ratio isn't asserted, because
    // timer noise on a loaded CI runner moves a few milliseconds by multiples.
    const [hostile, benign] = times(redact, text, fill(`Some prose about deploys, with a [link](${"deploy-production.md"}) & 50% more.\n`));
    if (hostile < 250) return;
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  });

  // Review of the GFM tables change: each line was asked whether it's a delimiter row by a pattern
  // whose runs both took a dash (a line of `|-`: 1.7 s at 64 KB, prose 44 ms), and each `<a` after a
  // table read as a browser reads its tag (`<a ` run together, each read to the end: 17.6 s).
  it.each([
    // (Under an anchor: a page with no link or tag reads no table.)
    ["a line of a delimiter row's characters, then text", `<a href="x">y\n${fill("|-")}x`],
    ["anchors with no `>`, after a table", `<a href="x">y\n\n| a |\n|---|\n${fill("<a ")}`],
    // Review, round 5: anchors that each read to the end, past a tag after a table, or in rows.
    ["anchors on every line, past a tag alone after a table", `| a |\n|---|\n<span>\n${fill('<a href="x">y\n')}`],
    ["anchors in every row", `| a |\n|---|\n${fill('| <a href="x">y |\n')}`],
    ["anchors only a browser reads, past a tag alone after a table", `| a |\n|---|\n<span>\n${fill("<a q<r ")}`],
    // (Each line's container markers read once, before a delimiter row or along one long line.)
    ["container markers before a delimiter row on every line", `<a href="x">y\n${fill("> > - |-|\n")}`],
    ["a line of block quote markers, then a delimiter row", `<a href="x">y\n${fill("> ")}\n|-|`],
    ["titles that never close, after a table", `<a href="x">y\n\n| a |\n|---|\n${fill('[x](a "')}`],
    // (Each inline link's extent read to its `)`: a sure link's `[` stands in no tail before it.)
    ["inline links whose destinations never close, after a table", `<a href="x">y\n\n| a |\n|---|\n${fill("[x](a")}`],
    ["inline links whose pointy destinations never close, after a table", `<a href="x">y\n\n| a |\n|---|\n${fill("[x](<")}`],
  ])("%s, at 64 KB: under 250 ms, or within 10× of prose", (what, text) => {
    const [hostile, benign] = times(redact, text, fill(`Some prose about deploys, with a [link](${"deploy-production.md"}) & 50% more.\n`));
    if (hostile < 250) return;
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  }, 120_000);

  // Review, round 6: anchors only a browser reads, past a tag after a table, each read as a browser
  // reads a tag to the next such `<a`. Read to the end instead, each held every attribute after it:
  // 2.2 s at 16 KB (prose 20 ms), and at 64 KB it ran out of memory.
  it("anchors only a browser reads, past a tag alone after a table, at 16 KB: under 250 ms, or within 10× of prose", () => {
    const size = (u: string) => u.repeat(Math.ceil(N / 4 / u.length)).slice(0, N / 4);
    const [hostile, benign] = times(redact, `| a |\n|---|\n<span>\n${size("<a q<r ")}`, size("Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n"));
    if (hostile < 250) return;
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
  }, 120_000);

  // And each `</a` after a table looked for its `>`, read to the end where none follows: a fast scan,
  // so 0.2 s at 64 KB, but quadratic all the same. At 1 MB against prose of that size, as below.
  it("`</a`s with no `>`, after a table, at 1 MB: within 4.5× of prose", () => {
    const text = `<a href="x">y\n\n| a |\n|---|\n${"</a ".repeat(4 * N)}`;
    const [hostile, benign] = times(redact, text, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((16 * N) / 74)));
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(4.5 * benign);
  }, 300_000);

  // At 64 KB a quadratic pass can still finish under 250 ms (a definition's label looked up
  // backwards took 234 ms there, and 2.9 s at 256 KB): so at 256 KB, against a bound a linear
  // pass meets many times over (about 0.25 s here). A slow CI runner under the suite's load
  // took a linear pass to 2 s (public main, 2026-11-14), so past the bound it's held against
  // prose of the same size on the same runner, as at 64 KB: about 3× when linear.
  it.each([
    ["definitions that never end", "]:a"],
    ["definitions after a bracket", "[x]:a "],
  ])("%s, at 256 KB: under 1.5 s, or within 10× of prose", (what, unit) => {
    const size = (u: string) => u.repeat(Math.ceil((4 * N) / u.length)).slice(0, 4 * N);
    const [hostile, benign] = times(redact, size(unit), size(`Some prose about deploys, with a [link](${"deploy-production.md"}) & 50% more.\n`));
    if (hostile < 1500) return;
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
  });

  // Review, round 4: a bogus comment an HTML block opens looked for its `>` from each line again
  // (247 ms at 64 KB, 1.8 s at 256 KB, against prose's 98 and 215: within 10× there, quadratic all
  // the same). At 1 MB against prose of that size, as above. Under an anchor and a link, which
  // read those spans.
  it.each([
    ["a processing instruction in an HTML block, then lines with no `>`", "<?\n", "x\n"],
    ["processing instructions on every line of an HTML block", "", "<?\n"],
  ])("%s, at 1 MB: within 4.5× of prose", (what, opener, unit) => {
    const text = `<a href="https://example.com/x">y</a> [z](https://example.com/w)\n\n<div>\n${opener}${unit.repeat(Math.ceil((16 * N) / unit.length))}`;
    const [hostile, benign] = times(redact, text, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((16 * N) / 74)));
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(4.5 * benign);
  }, 120_000);

  // Review, round 6: each anchor walked the containers its block and its end's share, level by
  // level: anchors in block quotes nested deep were quadratic (2.6 s at 160 KB, prose 0.1 s). This
  // shape costs about 9.5× prose when linear, so it's held to 20× at 320 KB, with no floor: a fast
  // runner would take the quadratic one under one (review, round 7).
  it("anchors in an HTML block in block quotes nested deep, each to a link two lines down, at 320 KB: within 20× of prose", () => {
    const quotes = ">".repeat(N);
    const text = `${quotes} <div>${"<a href=x>".repeat(N / 5)}\n${quotes}\n${quotes} see [y](z)\n![<b c='"'>](w)`;
    const [hostile, benign] = times(redact, text, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil(text.length / 74)));
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(20 * benign);
  }, 120_000);

  // Code review, round 6: each reference's paragraph was looked up among all of them. At
  // 1 MB that took 6.6× as long as prose of that size; indexed, 1.6× alone and up to 3.1×
  // under the full suite's load. Against prose on the same machine, so a slow runner moves both.
  // Its time isn't the check: six 1 MB redactions take about 4.6 s here and 13.5–16.6 s on CI,
  // and a slow runner took the public repo's main past the default 20 s before the ratio ran.
  it("references to many definitions that go, at 1 MB: within 4.5× of prose", () => {
    let text = "";
    for (let i = 0; text.length < 16 * N; i++) text += `> [l${i}]: ../security/rotate-db-credentials.md\n\n[l${i}]\n\n`;
    const prose = "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((16 * N) / 74));
    const [hostile, benign] = times(redact, text, prose);
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(4.5 * benign);
  }, 60_000);

  // Codex, on this branch: each line holding a link the pass in place can't take marked its
  // whole block again, so one paragraph of them was quadratic (3.6 s at 848 KB, main 0.35 s).
  it("links a code span holds the `[` of, on every line of one paragraph, at 1 MB: within 4.5× of prose", () => {
    const unit = "[Secret `[` x](../security/rotate-db-credentials.md)\n";
    const [hostile, benign] = times(redact, unit.repeat(Math.ceil((16 * N) / unit.length)), "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((16 * N) / 74)));
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(4.5 * benign);
  }, 60_000);

  // Codex, round 9: each anchor before a link read the blank lines before it again.
  it("anchors, then blank lines, a link and a `</a>`, at 256 KB: under 1.5 s, or within 10× of prose", () => {
    const text = `${"<a href=https://example.com>\n".repeat(Math.ceil((2 * N) / 29))}${"\n".repeat(2 * N)}[x](https://example.com)\n</a>`;
    const [hostile, benign] = times(redact, text, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((4 * N) / 74)));
    if (hostile < 1500) return;
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
  });

  // Codex, round 8: on a page with an anchor and a definition, each bracketed span was read as
  // a reference's label, however long (2.9 s at 131 KB, main 65 ms).
  it("brackets nested deep, on a page with an anchor and a definition, at 128 KB: under 250 ms, or within 10× of prose", () => {
    const text = `<a href=https://example.com>x</a>\n\n${"[".repeat(N)}${"]".repeat(N)}\n\n[v]: https://example.com`;
    const [hostile, benign] = times(redact, text, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((2 * N) / 74)));
    if (hostile < 250) return;
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
  });

  // Codex, round 6: each URL a tag holds asked for its anchor's extent again, each time
  // passing every anchor in the code before its `</a>` (40 s at 496 KB, main 0.19 s).
  it("an anchor with many URLs, many anchors in code before its `</a>`, at 256 KB: under 1.5 s, or within 10× of prose", () => {
    const [hostile, benign] = times(redact, `<a href=https://example.com ping="${"https://example.com/p ".repeat(8000)}">\n\`\`\`\n${"<a href=y>\n".repeat(8000)}\`\`\`\n</a>`, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((4 * N) / 74)));
    if (hostile < 1500) return;
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
  });

  // Codex, round 5: probing each anchor's extent looked through every anchor after it.
  it("anchors in one HTML block and one `</a>` at the end, at 1 MB: within 4.5× of prose", () => {
    const [hostile, benign] = times(redact, `<div>\n${"<a href=https://example.com>Public\n".repeat(Math.ceil((16 * N) / 35))}</a>`, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((16 * N) / 74)));
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(4.5 * benign);
  }, 60_000);

  // Codex, round 4: in one HTML block, each anchor looked through every comment before it, and
  // every anchor after it (12.1 s at 832 KB, main 0.19 s).
  it("comments and anchors alternating in one HTML block, at 1 MB: within 4.5× of prose", () => {
    const unit = '<!----><!----><!----><!----><a href="https://example.com/x">x\n</a>\n';
    const [hostile, benign] = times(redact, `<div>\n${unit.repeat(Math.ceil((16 * N) / unit.length))}`, "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((16 * N) / 74)));
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(4.5 * benign);
  }, 60_000);

  // A page is read in as many ways as what it holds anywhere multiplies to, and each way decoded the whole page again:
  // one line of these made 64 KB of prose take 5 times as long, and a real page of 88 KB took 3 times what its two
  // halves did (2026-12-30). A line is decoded once now for all the ways that show it alike. (The prose is as long
  // with a line of the same length that holds none of it.)
  // Then the URLs on a docs site, which are read the same ways: with nothing hidden, alone.
  const site = { ...repo, config: { ...repo.config, site_url: "https://docs.example.com/docs/" } };
  it.each([
    ["names", 3, repo],
    ["URLs on a docs site", 1.7, { ...site, pages: repo.pages.filter((p) => p.acl === "internal"), invalid: [] }],
  ])("one line that multiplies the ways a page is read for %s, at 64 KB: within %f× of the page without it", (_, times, repo) => {
    const prose = Array.from({ length: Math.ceil(N / 76) }, (_, i) => `Some prose about deploys, with a [link](deploy-production.md) & 50% more: ${i}.`);
    const page = (line: string) => [...prose.slice(0, 400), line, ...prose.slice(400)].join("\n");
    const [all, none] = bestInTurns((text) => redactLinks(text, FROM, repo, LOCAL_IDENTITY), [page("one<br>two <?x>y?> a\\~b \\_c _d_ e_f"), page("one, two, x, y, a, b, c, d, e and f")]);
    expect(all, `${Math.round(all)} ms against ${Math.round(none)} ms`).toBeLessThan(times * none);
  });

  // Codex, round 2: in a mirrored page, each anchor under a `<base>` marked its lines to the end
  // apart: 15.9 s at 480 KB (main 0.47 s). They're merged first, as the name sweep's are.
  it("anchors under a base, each running to the end, at 128 KB: under 250 ms, or within 10× of prose", () => {
    const find = (v: string) => [...v.matchAll(/pages\/900/g)].map((m): [number, number] => [m.index, m.index + 9]);
    const [hostile, benign] = times(
      (text) => linesWhere(text, find),
      `<base href="https://acme.atlassian.net/wiki/spaces/SEC/pages/">\n${'<a href="900">\n'.repeat(Math.ceil((2 * N) / 15))}`,
      "Some prose about deploys, with a [link](deploy-production.md) & 50% more.\n".repeat(Math.ceil((2 * N) / 74)),
    );
    if (hostile < 250) return;
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
  });

  // Each place a host can start is parsed only up to where an authority ends and DNS allows.
  it("a URL whose path holds parentheses before letters not in ASCII, at 256 KB: under 1.5 s", () => {
    const site = makeRepo({ ...INDEX }, { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` });
    try {
      const text = `see https://x.example/${"(\uff44".repeat(2 * N)}`;
      const t0 = performance.now();
      redactLinks(text, FROM, site, LOCAL_IDENTITY);
      expect(performance.now() - t0).toBeLessThan(1500);
    } finally {
      site.cleanup();
    }
  });

  // Merge gate, PR 53, round 2: finding a token the text doesn't hold, one `q` at a time.
  it("a long run like the token, before a reference whose definition goes, at 256 KB: under 1.5 s", () => {
    const text = `z${"q".repeat(4 * N)}\n\n[x]\n\n> [x]: ../security/rotate-db-credentials.md`;
    expect(best(text)).toBeLessThan(1500);
  });

  // Code review, round 5: a URL's unpaired `)`s cut one at a time took 7 s at 16 K.
  it("a site URL followed by closing parentheses, at 256 KB: under 1.5 s", () => {
    const site = makeRepo({ ...INDEX }, { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` });
    try {
      const text = `see https://docs.example.com/docs/handbook${")".repeat(4 * N)}`;
      const t0 = performance.now();
      redactLinks(text, FROM, site, LOCAL_IDENTITY);
      expect(performance.now() - t0).toBeLessThan(1500);
    } finally {
      site.cleanup();
    }
  });
});

describe("page loading: input size", () => {
  it("reads a page's links in linear time", () => {
    // `extractLinks` runs on every page load; `![` repeated was quadratic there too.
    const N = 64 * 1024;
    const prose = "See [the runbook](deploy-production.md) first.\n".repeat(N / 46);
    // And titles that never close: one in parentheses ran to the end of the page (228 ms).
    for (const unit of ["[a", "![", "[a](", "[x]: ", "[a](b (", `[a](b '[a](b "`, "[a](<"]) {
      const [hostile, benign] = times(extractLinks, unit.repeat(N / unit.length), prose);
      expect(hostile, `${JSON.stringify(unit)}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
    }
  });

  it("reads a link however long its text, destination or title", () => {
    // Merge gate, PR 13: bounds of 999 and 2,000 characters made long links vanish from
    // lint's view; main had none, and CommonMark bounds only a definition's label.
    const long = "a".repeat(5000);
    expect(extractLinks(`[${long}](x.md)`)).toEqual(["x.md"]);
    expect(extractLinks(`[a](${long}.md)`)).toEqual([`${long}.md`]);
    expect(extractLinks(`[a](<${long} b.md>)`)).toEqual([`${long} b.md`]);
    expect(extractLinks(`[a](x.md "${long}")`)).toEqual(["x.md"]);
    expect(extractLinks(`[a](x.md (${long} \\(b\\)))`)).toEqual(["x.md"]);
    expect(extractLinks(`[r]: ${long}.md "${long}"`)).toEqual([`${long}.md`]);
  });
});

describe("read: supersedes", () => {
  const copy = copyAcme();
  afterAll(copy.cleanup);
  const glossary = join(copy.root, "knowledge/glossary.md");
  writeFileSync(glossary, readFileSync(glossary, "utf8").replace(/^---\n/, "---\nsupersedes: [rb-rotate-db-creds, rb-deploy-legacy, zz-unknown, broken-one]\n"));
  writeFileSync(join(copy.root, "knowledge/runbooks/broken.md"), "---\ntitle: Broken\nid: broken-one\n---\nNo valid frontmatter.\n");
  const read = async (who: Identity) => {
    const page = await new KnowledgeService(copy.root, { get: async () => who, fresh: async () => who, github: null }, () => NOW).read({ id: "glossary" });
    return page as { supersedes: string[] };
  };

  it("lists only pages the caller could look up", async () => {
    expect(loadRepo(copy.root).byId.get("glossary")?.supersedes).toContain("rb-rotate-db-creds");
    expect((await read(LOCAL_IDENTITY)).supersedes).toEqual(["rb-deploy-legacy", "zz-unknown"]);
    const sam: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
    expect((await read(sam)).supersedes).toEqual(["rb-rotate-db-creds", "rb-deploy-legacy", "zz-unknown"]);
  });

  it("can't name a mirrored page: a page that tries doesn't load, so nothing of it is served", async () => {
    // Merge gate, PR 13, round 8: the filter reads repo pages only. A mirror id holds `:`,
    // which a canonical id can't, so `supersedes` can't hold one (schema.ts `ID`).
    const parsed = parsePage("knowledge/x.md", readFileSync(glossary, "utf8").replace(/^supersedes: .*$/m, "supersedes: [mirror:confluence:SEC:900]"));
    expect(isPage(parsed)).toBe(false);
    expect((parsed as InvalidPage).issues.map((i) => i.field)).toEqual(["supersedes"]);
  });
});

describe("mirrored pages: links to repo pages", () => {
  it("redacts a wiki page's URL to a repo page the reader can't see, and keeps one they can", async () => {
    const acme = acmeOnGitHub();
    try {
      const page = mirrorPage("ENG", "301", "Old rotation notes", `Rotate with [the runbook](${URL}), after [the index](https://github.com/acme/knowledge/blob/main/knowledge/index.md).`, { owner_team: "platform" });
      await writeMirror(acme.root, { ENG: [page] });
      serveMirror(acme.root);
      const as = (teams: string[]) => {
        const who: Identity = { mode: "github", login: "x", teams: new Set(teams), repoAccess: true, canWrite: true };
        return new KnowledgeService(acme.root, { get: async () => who, fresh: async () => who, github: null }, () => NOW);
      };
      const pat = await as(["platform"]).read({ id: page.id });
      expect(pat.content).toBe(`Rotate with ${RESTRICTED}, after [the index](https://github.com/acme/knowledge/blob/main/knowledge/index.md).`);
      const found = await as(["platform"]).search({ query: "rotate runbook old rotation notes" });
      expect(found.mirrored?.map((m) => m.id)).toEqual([page.id]);
      expect(JSON.stringify(found)).not.toContain("rotate-db-credentials");
      expect((await as(["security"]).read({ id: page.id })).content).toBe(page.markdown);
    } finally {
      acme.cleanup();
    }
  });
});

describe("linesWhere: what a SUB stands for", () => {
  // Each view's SUB carries the characters it stands for, decoded, so the mirror sweep can hand a URL
  // parser what it reads (in a host, `ａ` is `a`). A run broken across lines is one in the joined
  // view, its characters joined too; references and percent-encoding decode as each view decodes.
  const wides = (text: string) => {
    const seen = new Set<string>();
    linesWhere(text, function* (view, _cased, _opaque, wide) {
      for (let k = 0; k < view.length; k++) if (view[k] === "\u001a") seen.add(wide(k) ?? "(none)");
      yield* [];
    });
    return [...seen].sort();
  };

  it("as written, with nothing to decode", () => {
    expect(wides("ａｂ q\u0301 x。y")).toEqual(["q\u0301", "。", "ａｂ"].sort());
  });

  it("joined across a line break, as one run", () => {
    expect(wides("aａ\nｂb")).toEqual(["ａ", "ａｂ", "ｂ"].sort());
    // After the run that was joined, each SUB still carries its own.
    expect(wides("ａ\nｂ ｃ")).toEqual(["ａ", "ａｂ", "ｂ", "ｃ"].sort());
  });

  it("decoded from references, numeric or named, with or without a `;`, and from percent-encoding", () => {
    expect(wides("&aopf; &#xff41 &#37;EF%BD%81 <div>&ordfx</div> %E3%80%82")).toEqual(["\u{1d552}", "ª", "。", "ａ"].sort());
  });

  it("as the characters a reference stands for, where it stands for ASCII and a character that isn't", () => {
    // `&bne;` is `=` and U+20E5 (review, round 13: the SUB carried a placeholder).
    expect(wides("&bne; &nvlt;")).toEqual(["\u20d2", "\u20e5"].sort());
  });

  it("a mark after a letter decoded from percent-encoding, as a browser decodes it", () => {
    // The `%63` decoded first, then the mark (review, round 13): decoded together, their SUB holds
    // the letter and the mark, and isn't an ASCII character decoded (`opaque`); the mark written
    // after the `%63` doesn't keep it from being decoded.
    const seen: string[] = [];
    linesWhere("//a%63%CD%8Fme //a%63\u034fme", function* (view, _cased, opaque, wide) {
      for (const k of opaque) expect(view[k]).not.toBe("\u001a");
      seen.push(view.split(" ").map((run) => [...run].map((c, k) => (c === "\u001a" ? `[${wide(view.indexOf(run) + k)}]` : c)).join("")).join(" "));
      yield* [];
    });
    expect(seen).toContain("//a[c\u034f]me //ac[\u034f]me");
  });

  it("HTML's legacy names, read as written too", () => {
    // Markdown reads `&reg` as written, and an attribute does before a letter: each view reads it so,
    // and each again with legacy names decoded (review, round 13: decoded in every view, a title
    // holding `&regulations` was never read as written).
    const views = new Set<string>();
    linesWhere("/display/SEC/Rules&regulations", function* (view) {
      views.add(view.trim());
      yield* [];
    });
    expect([...views].sort()).toEqual(["/display/sec/rules&regulations", "/display/sec/rules\u001aulations"].sort());
  });

  it("no legacy views for a name a reference with its `;` reads first", () => {
    // `&nbsp;` is a reference before it's the legacy `&nbsp`, so views with legacy names decoded read
    // it alike: none are built (review, round 14: each view of a page full of them was read twice).
    const reads = (text: string) => {
      let n = 0;
      linesWhere(text, function* () {
        n++;
        yield* [];
      });
      return n;
    };
    const plain = reads("See /display/SEC/a&amp;b now.");
    expect(reads("See /display/SEC/a&nbsp;b now.")).toBe(plain);
    expect(reads("See /display/SEC/a&nbsp;b&nbsp;c&copy;d now.")).toBe(plain);
    // A control: without its `;`, the legacy name is read in views of its own.
    expect(reads("See /display/SEC/a&nbspb now.")).toBe(2 * plain);
    expect(reads("See /display/SEC/a&nbsp;b&nbspc now.")).toBe(2 * plain);
  });
});

// The web app shows `~~` struck and `*` as emphasis wherever GFM pairs them, however far apart
// and however they cross. The sweep pairs marks its own, bounded way (`PAIRED`), so a path those
// marks cut up could show whole there. And an agent, which gets the markdown, reads past any mark:
// `in**dex.md` hid nothing from one (2026-12-23). So a path is also read with every mark gone.
describe("link redaction: a path cut up by marks", () => {
  const far = "word ".repeat(60);
  const CUT: [string, string][] = [
    ["a strike longer than the sweep pairs", `knowledge/sec~~urity/${far}~~ and knowledge/sec~~urity/rotate-db-credentials.md ${far}~~`],
    ["emphasis longer than that", `**${far}x knowledge/sec**urity/rotate-db-credentials.md`],
    ["a lone ~ before", "~a knowledge/sec~~urity/rotate-db-cre~~dentials.md"],
    ["a lone * before", "*a knowledge/sec**urity/rotate-db-cre**dentials.md"],
    ["strikes that cross", "~~x~ knowledge/sec~~urity/rotate-db-cre~~dentials.md b~"],
    ["its own mark, beside those cut", "~a knowledge/sec~~urity/break\\_gl~~ass.md"],
    ["a reference beside them", "~a knowledge/sec~~urity/rotate-db&#45;cre~~dentials.md"],
    ["a _ that pairs further off", "_a knowledge/_security_/rotate-db-credentials.md"],
    ["from this page", "~a ../sec~~urity/rotate-db-cre~~dentials.md"],
    ["one that pairs with nothing", "knowledge/security/rotate-db-cre**dentials.md"],
    ["one of one character", "knowledge/security/rotate-db-cre*dentials.md"],
    ["an escaped one", "knowledge/security/rotate-db-cre\\*dentials.md"],
    ["a code span longer than the sweep pairs", `\`${far}knowledge/security/rotate\`-db-credentials.md`],
    ["a _ longer than that", `__${far}knowledge/security__/rotate-db-credentials.md`],
    ["a link's text longer than that", `[${far}knowledge/security/rotate](https://example.com/ok)-db-credentials.md`],
    ["an image's", `![${far}knowledge/security/rotate](https://example.com/ok)-db-credentials.md`],
    ["a \\ between folders, its mark after it", "knowledge\\~security\\rotate-db-cre*dentials.md"],
    ["a run of marks after one", "knowledge\\**security\\~~rotate-db-credentials.md"],
    ["brackets deeper than it goes", `${"[a ".repeat(6)}knowledge/security/rotate${"]".repeat(6)}-db-credentials.md`],
    // A `~` is a folder's own character too (`ops~old`), so no path was read as starting after one.
    // Nor after a character written as a reference, which code and a bare URL show as it's written.
    ["right after a reference to a character of a path, in code", "`old&#45;security/rotate-db-credentials.md`"],
    ["the same, in a bare URL", "https://a.example/~&#95;security/rotate-db-credentials.md"],
    ["struck, right after a word", "old~~security/rotate-db-credentials.md~~"],
    ["right after a ~ that shows, alone", "old~security/rotate-db-credentials.md"],
    ["the same, after a folder's name", "knowledge/__~security/rotate-db-credentials.md"],
    ["the same, a tag inside the path and a ~~ after it", "a~~ b~~c~~security/rotate-<b></b>db-credentials.md, then a~~"],
  ];
  const nina = FUZZ_IDENTITIES[1]!;

  it.each(CUT)("%s", (_what, line) => {
    const text = `Before.\n\n${line}\n\nAfter.`;
    expect(redactLinks(text, FROM, repo, nina)).toBe(`Before.\n\n${RESTRICTED}\n\nAfter.`);
    // Someone who can see the page sees the line.
    expect(redactLinks(text, FROM, repo, FUZZ_IDENTITIES[3]!)).toBe(text);
  });

  // A run of `_` gives up as many as it needs, so what it leaves can be the page's own; and a mark
  // of the page's own can be written as a reference, which shows and pairs with nothing.
  const L = `${"a".repeat(150)}/${"b".repeat(150)}`;
  it.each([
    ["two of three, the page's own left", "_keys", `knowledge/___ke~~ys~~/${L}/x__.md`],
    ["one of two", "_keys", `knowledge/__ke~~ys~~/${L}/x_.md`],
    ["two of three at the end", "keys_", `__knowledge/ke~~ys~~___/${L}/x.md`],
    ["the page's own as a reference", "_keys", `~a knowledge/&#95;ke~~ys/${L}/x~~.md`],
    ["the page's own as a named one, and an escape", "a_b~c", `~a knowledge/a&lowbar;b\\~c/${"a".repeat(150)}/~~${"b".repeat(150)}/x~~.md`],
    ["the page's own escaped, which a lone one before it can't pair with", "ke~ys", `~a knowledge/ke\\~ys/${L}/x~.md`],
    ["none, but a code span whose edge spaces go", "keys", `~~a ${"far ".repeat(80)}knowledge/ke~~ys/${"a".repeat(150)}/\` ${"b".repeat(150)}/x.md \``],
    ["one written and one a reference", "_k_eys", `~a knowledge/&#95;k_e~~ys/${L}/x~~.md`],
    ["a ~ of the page's own as a reference", "ke~ys", `~a knowledge/ke&#126;y~~s/${L}/x~~.md`],
    ["a reference between letters beyond ASCII", "k\u00e9_\u00e8ys", `~a knowledge/k\u00e9&#95;\u00e8y~~s/${L}/x~~.md`],
    ["a * of the page's own as a reference, between letters beyond ASCII", "k\u00e9*\u00e8ys", `~a knowledge/k\u00e9&#42;\u00e8y~~s/${L}/x~~.md`],
    ["none, but a comment that ends sooner in a browser", "keys", `~a knowledge/ke<!--x--!>ys/${L}/x~.md <!-- -->`],
    ["a folder named with a mark alone", "_", `~a knowledge/_/${"a".repeat(150)}/~~${"b".repeat(150)}/x~~.md`],
    ["the page's own percent-encoded", "_keys", `~a https://github.com/acme/knowledge/blob/main/knowledge/%5Fke~~ys/${L}/x~~.md`],
    ["letters beyond ASCII on both sides of a mark", "k\u00e9\u00e8y", `~a knowledge/k\u00e9~~\u00e8y/${L}/x~~.md`],
  ])("where the page's own name holds what a mark is made of: %s", (_what, dir, line) => {
    const r = makeRepo({ ...INDEX, [`knowledge/${dir}/${L}/x.md`]: page({ id: "x", owner_team: "security", acl: "security" }) });
    try {
      expect(redactLinks(`Before.\n\n${line}\n\nAfter.`, "knowledge/index.md", r, nina)).toBe(`Before.\n\n${RESTRICTED}\n\nAfter.`);
    } finally {
      r.cleanup();
    }
  });

  it("keeps a visible page's GitHub URL whose own name pairs as marks do, read as it shows", () => {
    const r = makeRepo({ ...INDEX, "knowledge/_open_/x.md": page({ id: "x" }) }, { config: `${DEFAULT_CONFIG}  repo: acme/knowledge\n` });
    const url = (name: string) => `See https://github.com/acme/knowledge/blob/main/knowledge/${name}/x.md`;
    try {
      expect(redactLinks(url("_open_"), "knowledge/index.md", r, nina)).toBe(url("_open_"));
      expect(redactLinks(url("_shut_"), "knowledge/index.md", r, nina)).toBe(RESTRICTED); // no page: it fails closed
    } finally {
      r.cleanup();
    }
  });

  it("a ~ that is a hidden folder's own, whatever page the path after it names", () => {
    const hidden = { owner_team: "security", acl: "security" };
    const r = makeRepo({ ...INDEX, "knowledge/ops~sec/x.md": page({ id: "a", ...hidden }), "knowledge/team/sec/x.md": page({ id: "b" }), "knowledge/team/y.md": page({ id: "c" }), "knowledge/team/z.md": page({ id: "d", ...hidden }), "knowledge/sec/x.md": page({ id: "e", ...hidden }) });
    const read = (text: string) => redactLinks(text, "knowledge/team/y.md", r, nina);
    try {
      // `sec/x.md` is the reader's own page from here, and says nothing of the folder.
      for (const line of ["See knowledge/ops~sec/x.md", "See ops~sec/x.md", "old~ops~sec/x.md", "old~~ops~sec/x.md~~", "old~~z.md~~", "old~../sec/x.md", "`old&#95;z.md`"]) expect(read(line), line).toBe(RESTRICTED);
      for (const line of ["old~sec/x.md", "old~~sec/x.md~~", "old~y.md", "`old&#45;sec/x.md`"]) expect(read(line), line).toBe(line);
      // A `/` decoded goes on with the path: the reader's own page, not the hidden one its end spells.
      for (const line of ["See knowledge/team&#47;sec/x.md", "See knowledge/team%2Fsec/x.md"]) expect(redactLinks(line, "knowledge/index.md", r, nina), line).toBe(line);
    } finally {
      r.cleanup();
    }
  });

  it("keeps a visible page's path that a hidden one's differs from by a `_` the line doesn't hold", () => {
    const hidden = { owner_team: "security", acl: "security" };
    const r = makeRepo(
      { ...INDEX, "knowledge/ops/setup.md": page({ id: "setup" }), "knowledge/ops/setup_.md": page({ id: "setup-old", slug: "/ops/setup_", ...hidden }), "knowledge/_ops/index.md": page({ id: "ops-old", ...hidden }) },
      { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` },
    );
    try {
      for (const line of ["~~Old~~ knowledge/ops/setup.md", "**See** knowledge/ops/set~~up~~.md", "*See* https://docs.example.com/docs/ops/setup now", "~a docs.example.com/docs/ops/set~~up~~", "~a &amp; **b** 5%25: docs.example.com/docs/ops/set~~up~~", "On_call.\n\n~a knowledge/ops/set~~up~~.md"]) expect(redactLinks(line, "knowledge/index.md", r, nina), line).toBe(line);
      for (const line of ["knowledge/ops/set~~up~~\\_.md", "~a docs.example.com/docs/ops/set~~up~~&#95;"]) expect(redactLinks(line, "knowledge/index.md", r, nina), line).toBe(RESTRICTED);
    } finally {
      r.cleanup();
    }
  });

  it("a route on a docs site whose own address holds a mark", () => {
    const hidden = { owner_team: "security", acl: "security" };
    const r = makeRepo({ ...INDEX, "knowledge/_keys/hsm.md": page({ id: "c", ...hidden }), "knowledge/_/notes.md": page({ id: "notes", ...hidden }) }, { config: `${DEFAULT_CONFIG}site_url: https://our_docs.example.com/~team/my_docs/\n` });
    try {
      const site = "our_docs.example.com/~team/my_docs";
      for (const line of [`~a ${site}/_ke~~ys/hs~~m`, `${site}/___ke~~ys~~/hsm__`, `~a ${site}/%5Fke~~ys/hs~~m`, `~a ${site}/_/no~~te~~s`, `~a our&#95;docs.example.com/~team/my_docs/_ke~~ys/hs~~m`]) expect(redactLinks(line, "knowledge/index.md", r, nina), line).toBe(RESTRICTED);
      const other = `~a ${site}/in~~d~~ex`;
      expect(redactLinks(other, "knowledge/index.md", r, nina)).toBe(other);
    } finally {
      r.cleanup();
    }
  });

  it("keeps a name's own `_` where none can be a mark: alone, between letters, escaped or decoded", () => {
    const hidden = { owner_team: "security", acl: "security" };
    const r = makeRepo({ ...INDEX, "knowledge/ops/on_call.md": page({ id: "a" }), "knowledge/ops/oncall.md": page({ id: "b", ...hidden }), "knowledge/ops/_plan.md": page({ id: "c" }), "knowledge/ops/plan.md": page({ id: "d", ...hidden }), "knowledge/ops/_keys.md": page({ id: "e", ...hidden }) }, { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` });
    const read = (text: string) => redactLinks(text, "knowledge/index.md", r, nina);
    try {
      for (const text of ["**See** knowledge/ops/on_call.md", "`knowledge/ops/on_call.md` and snake_case_names", "knowledge/ops/on\\_call.md", "*x* knowledge/ops/on&#95;call.md", "~a knowledge/ops/_plan.md", "_Emphasis_ here.\n\nknowledge/ops/on_call.md", "docs.example.com/docs/ops/on_call **now**", "\\_a knowledge/ops/on_call.md b_", "a_ knowledge/ops/on_call.md _b", "_a_ x\n\n*b docs.example.com/docs/ops/on_call now"]) expect(read(text), text).toBe(text);
      // Where one can, it may not show, and the page it would name is hidden. And a hidden page's own.
      for (const text of ["_a knowledge/ops_/plan.md", "__a\nknowledge/ops__/plan.md", "~a knowledge/ops/_ke**ys.md", "knowledge/ops/\\_ke*ys.md"]) expect(read(text), text).not.toMatch(/plan|ke\**ys/);
      // Which is so of its whole block, and no further: a page alike but for a `_` goes with it.
      expect(read("_a_ knowledge/ops/on_call.md\n\nknowledge/ops/on_call.md")).toBe(`${RESTRICTED}\n\nknowledge/ops/on_call.md`);
    } finally {
      r.cleanup();
    }
  });

  it("reads a line with no mark in it as written, and an encoded one as a mark", () => {
    const hidden = { owner_team: "security", acl: "security" };
    const r = makeRepo({ ...INDEX, "knowledge/ops/ab.md": page({ id: "a" }), "knowledge/ops/a~b.md": page({ id: "b", ...hidden }), "knowledge/sec/hsm.md": page({ id: "c", ...hidden }) }, { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` });
    const read = (text: string) => redactLinks(text, "knowledge/index.md", r, nina);
    try {
      for (const text of ["See knowledge/ops/ab.md.", "See docs.example.com/docs/ops/ab now", "See ops/ab.md.\n\n**Then** deploy."]) expect(read(text), text).toBe(text);
      for (const cut of ["se**c/hsm", "se%2A%2Ac/hsm", "se&#42;c/hsm", "se%7Ec/hs%60m"]) {
        for (const line of [`https://docs.example.com/docs/${cut}`, `knowledge/${cut}.md`]) expect(read(`Before.\n\n${line}\n\nAfter.`), line).toBe(`Before.\n\n${RESTRICTED}\n\nAfter.`);
      }
    } finally {
      r.cleanup();
    }
  });

  it("redacts a URL to a file the repo doesn't have (on another branch, its ACL can't be read), and keeps one to a page", () => {
    // Its names hold a `_` too: the repo's and the root's. And a reader nothing is hidden from is treated alike.
    const config = "format: 1\nknowledge_root: my_docs\ngithub:\n  org: acme\n  repo: acme/my_kb\n";
    const files = { "my_docs/index.md": page({ id: "index" }), "my_docs/ops/on_call.md": page({ id: "a" }), "my_docs/ops/a*b.md": page({ id: "c" }) };
    const [open, closed] = [makeRepo(files, { config }), makeRepo({ ...files, "my_docs/x.md": page({ id: "x", owner_team: "security", acl: "security" }) }, { config })];
    const url = "https://github.com/acme/my_kb/blob/main/my_docs/";
    try {
      for (const r of [open, closed]) {
        const read = (text: string) => redactLinks(text, "my_docs/index.md", r, nina);
        for (const line of [`\`${far}${url}ops/n\`ew.md`, `[${far}${url}ops/n](https://example.com/ok)ew.md`, `~a ${url}o~~ps/n~ew.md`, `_a ${url}ops_/n**ew.md b_`, `__${far}${url}ops__/new.md`, `_${far}https://github.com/acme/my_kb/blob/main/my_docs_/ops/new.md`]) {
          expect(read(`Before.\n\n${line}\n\nAfter.`), line).toBe(`Before.\n\n${RESTRICTED}\n\nAfter.`);
        }
        for (const line of [`\`${far}${url}ops/on\`_call.md`, `**${url}ops/on_call.md**s`, `[${url}ops/on_call.md][x]`, `${url}ops/on_call.md[^1]`, `\`${url}ops/on_call.md\`-based`, `_a_ ${url}ops/on_call.md`, `_a ${url}ops/on_call.md b_`, `${url}ops/**now**`, `~a ${url}ops/a%2Ab.md`, `**See** ${url}ops/a%2Ab.md`, `_a_ ${url}ops/on%5Fcall.md`]) expect(read(line), line).toBe(line);
      }
    } finally {
      open.cleanup();
      closed.cleanup();
    }
  });

  it("keeps globs and names in brackets", () => {
    for (const text of ["`knowledge/**/*.md`, `**/index.md` and `security/*`", "knowledge/security/*.md", "- [ ] knowledge/runbooks/[slug].md", "| `*.md` | **knowledge/** | _security_ |"]) expect(redactLinks(text, FROM, repo, nina)).toBe(text);
  });

  it("reads a site on an IPv6 host, whose brackets are its own", () => {
    const r = makeRepo({ ...INDEX, "knowledge/sec/hsm.md": page({ id: "hsm", owner_team: "security", acl: "security" }) }, { config: `${DEFAULT_CONFIG}site_url: http://[::1]:8080/docs/\n` });
    try {
      expect(redactLinks("*a http://[::1]:8080/docs/se**c/hs**m", "knowledge/index.md", r, nina)).toBe(RESTRICTED);
      expect(redactLinks("*a http://[::1]:8080/docs/in**de**x", "knowledge/index.md", r, nina)).toBe("*a http://[::1]:8080/docs/in**de**x");
    } finally {
      r.cleanup();
    }
  });

  it("reads a text whose lines end with \\r\\n", () => {
    expect(redactLinks(`Before.\r\n\r\n${CUT[2]![1]}\r\n`, FROM, repo, nina)).toBe(`Before.\r\n\r\n${RESTRICTED}\n`);
  });

  it("a page whose own name holds a mark, and its route on a docs site", () => {
    const secret = (id: string, over = {}) => page({ id, owner_team: "security", acl: "security", ...over });
    const r = makeRepo({ ...INDEX, "knowledge/_keys/plan.md": secret("a"), "knowledge/keys/pl~an.md": secret("b"), "knowledge/keys/hsm.md": secret("c") }, { config: `${DEFAULT_CONFIG}site_url: https://docs.example.com/docs/\n` });
    try {
      for (const line of ["~a knowledge/_ke~~ys/pl~~an.md", "~a knowledge/ke~~ys/p~~l~an.md", "~a docs.example.com/docs/ke~~ys/hs~~m"]) expect(redactLinks(line, "knowledge/index.md", r, nina), line).toBe(RESTRICTED);
    } finally {
      r.cleanup();
    }
  });

  it("keeps a visible page's path, and marks around other text", () => {
    for (const text of ["~a knowledge/run~~books/rollback-de~~ploy.md", "~~security~~ *rotate* `db` [credentials] a_b*c", "team_secret and ~~knowledge~~ / *security*"]) expect(redactLinks(text, FROM, repo, nina)).toBe(text);
  });

  it("is what the web app's service answers, and what an agent is sent", async () => {
    const line = "~a knowledge/sec~~urity/rotate-db-cre~~dentials.md";
    const copy = copyAcme();
    const abs = join(copy.root, "knowledge/runbooks/rollback-deploy.md");
    writeFileSync(abs, `${readFileSync(abs, "utf8")}\n${line}\n`);
    const who: Identity = { ...nina, mode: "local", login: null }; // the example's folder, on no GitHub
    const identity = { get: async () => who, fresh: async () => who, github: null };
    const [agent, web] = [new KnowledgeService(copy.root, identity, () => NOW), new KnowledgeService(copy.root, identity, () => NOW)];
    web.surface = "http";
    try {
      const read = (await agent.read({ id: "rb-rollback-deploy" })) as { content: string };
      const shown = (await web.uiPage({ id: "rb-rollback-deploy" })) as { content: string };
      expect(read.content).toContain(`\n${RESTRICTED}\n`);
      expect(read.content).not.toContain("urity");
      expect(shown.content).toBe(read.content);
      // Nor does a search there find the page by a word of it.
      const serve = new KnowledgeService(copy.root, identity, () => NOW, new RepoLoader(copy.root, { positions: true, now: () => NOW }));
      serve.surface = "http";
      expect(((await serve.uiSearch({ query: "urity", include_stale: true })) as { results: unknown[] }).results).toEqual([]);
      serve.close();
      expect((await agent.search({ query: "urity", include_stale: true })).results).toEqual([]);
      // So a whole new body isn't taken from either: it would write the placeholder into the page.
      for (const s of [agent, web]) await expect(s.proposeEdit({ id: "rb-rollback-deploy", body: "new", reason: "r" })).rejects.toThrow("this page links to pages you can't see");
    } finally {
      agent.close();
      web.close();
      copy.cleanup();
    }
  });

  it("is what the web app shows of an old version, and both of a mirrored page", async () => {
    const line = "~a knowledge/sec~~urity/x~~.md";
    const r = makeRepo({ "knowledge/index.md": page({ id: "index", title: "Index" }, `# Index\n\n${line}\n`), "knowledge/security/x.md": page({ id: "x", owner_team: "security", acl: "security" }) }, { config: `${DEFAULT_CONFIG}mirror:\n  serve: true\n` });
    const g = gitAt(r.root);
    g.commit("2026-10-01");
    g.write({ "knowledge/index.md": page({ id: "index", title: "Index" }, "# Index\n\nGone.\n") });
    const sha = g.commit("2026-10-02");
    await writeMirror(r.root, { ENG: [mirrorPage("ENG", "101", "Old wiki", `See ${line} there.`)] });
    const who: Identity = { ...nina, mode: "local", login: null };
    const identity = { get: async () => who, fresh: async () => who, github: null };
    const [agent, web] = [new KnowledgeService(r.root, identity, () => NOW), new KnowledgeService(r.root, identity, () => NOW)];
    web.surface = "http";
    try {
      const change = JSON.stringify(await web.uiHistory({ id: "index", commit: sha }));
      expect(change).toContain(RESTRICTED);
      expect(change).not.toContain("urity");
      expect(JSON.stringify(await web.read({ id: "mirror:confluence:ENG:101" }))).toContain(RESTRICTED);
      expect(JSON.stringify(await agent.read({ id: "mirror:confluence:ENG:101" }))).toContain(RESTRICTED);
    } finally {
      agent.close();
      web.close();
      r.cleanup();
    }
  });
});
