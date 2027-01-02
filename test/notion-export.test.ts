import { describe, expect, it, vi } from "vitest";
import { isTableCell, parseGfm, textIn } from "../src/core/gfm.js";
import { pageLinks } from "../src/core/links.js";
import { type ConvertedPage, convertNotionExport, type ExportFile, type KnownPages, type Pick, readCsv, type Room } from "../src/core/notion-export.js";
import { resolveLink } from "../src/core/repo.js";
import { png } from "./image-fixtures.js";

// A Notion "Markdown & CSV" export, converted in memory: no disk, no repo, as an app screen would
// call it. What lands on disk is test/import.test.ts's.

const A = "1a2b3c4d5e6f47089a0b1c2d3e4f5061";
const B = "2a2b3c4d5e6f47089a0b1c2d3e4f5062";
const C = "3a2b3c4d5e6f47089a0b1c2d3e4f5063";
const D = "4a2b3c4d5e6f47089a0b1c2d3e4f5064";

// A small JPEG, and the segments that carry metadata.
const u16 = (n: number) => Buffer.from([n >> 8, n & 255]);
const segment = (marker: number, data: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), u16(data.length + 2), data]);
const jpeg = (...middle: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...middle, segment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])), segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, 0xff, 0xd9])]);
/** EXIF with a camera's name and, unless null, an orientation: each a 12-byte entry of its one directory. */
const exif = (orientation: number | null) => {
  const entries = [[0x10f, 2, 0, 0], ...(orientation === null ? [] : [[0x112, 3, 1, orientation << 16]])];
  const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  return segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0MM\0*", "latin1"), u32(8), u16(entries.length), ...entries.map(([tag, type, count, value]) => Buffer.concat([u16(tag!), u16(type!), u32(count!), u32(value!)])), u32(0)]));
};

const none: KnownPages = { ids: new Set(), paths: new Set(), notion: new Map() };
const convert = (files: Record<string, string | Buffer>, known: Partial<KnownPages> = {}, pick: Pick = {}, tables?: Room) =>
  convertNotionExport(
    Object.entries(files).map(([path, content]): ExportFile => {
      const bytes = typeof content === "string" ? Buffer.from(content) : content;
      return { path, size: bytes.length, read: () => bytes };
    }),
    "knowledge/notion",
    { ...none, ...known },
    pick,
    tables,
  );
const byPath = (pages: ConvertedPage[]) => Object.fromEntries(pages.map((p) => [p.path, p]));
const only = (files: Record<string, string | Buffer>) => {
  const { pages } = convert(files);
  expect(pages).toHaveLength(1);
  return pages[0]!;
};

describe("a Notion export's names", () => {
  it("names a page by its title, keeps its Notion id apart, and puts subpages in its folder", () => {
    const { pages, left } = convert({
      [`Eng Wiki ${A}.md`]: "# Eng Wiki\n\nHi.\n",
      [`Eng Wiki/Deploy the API ${B}.md`]: "# Deploy the API\n\nSteps.\n",
      [`Eng Wiki/Deploy the API/Rollback ${C}.md`]: "# Rollback\n",
    });
    expect(left).toEqual([]);
    expect(pages.map((p) => [p.path, p.id, p.title, p.notionId])).toEqual([
      ["knowledge/notion/eng-wiki.md", "eng-wiki", "Eng Wiki", A],
      ["knowledge/notion/eng-wiki/deploy-the-api.md", "deploy-the-api", "Deploy the API", B],
      ["knowledge/notion/eng-wiki/deploy-the-api/rollback.md", "rollback", "Rollback", C],
    ]);
  });

  it("reads folders that carry the id too, and names that carry none", () => {
    expect(convert({ [`Wiki ${A}.md`]: "# Wiki\n", [`Wiki ${A}/Sub ${B}.md`]: "# Sub\n" }).pages.map((p) => p.path)).toEqual(["knowledge/notion/wiki.md", "knowledge/notion/wiki/sub.md"]);
    const plain = convert({ "Wiki.md": "# Wiki\n\n[Sub](Wiki/Sub.md)\n", "Wiki/Sub.md": "# Sub\n" }).pages;
    expect(plain.map((p) => [p.path, p.notionId])).toEqual([["knowledge/notion/wiki.md", null], ["knowledge/notion/wiki/sub.md", null]]);
    expect(pageLinks(plain[0]!.body)).toEqual(["wiki/sub.md"]);
  });

  it("drops the folders an export is wrapped in, and keeps a teamspace's", () => {
    const { pages } = convert({ [`Export-1/Part-1/Eng/Deploy ${A}.md`]: "# Deploy\n", [`Export-1/Part-1/Ops Team/Page ${B}.md`]: "# Page\n" });
    expect(pages.map((p) => p.path)).toEqual(["knowledge/notion/eng/deploy.md", "knowledge/notion/ops-team/page.md"]);
  });

  it("numbers a title that's taken, here or in the repo, and never takes index or glossary", () => {
    const { pages } = convert(
      { [`a/Notes ${A}.md`]: "# Notes\n", [`b/Notes ${B}.md`]: "# Notes\n", [`b/Index ${C}.md`]: "# Index\n", [`b/Glossary ${D}.md`]: "# Glossary\n" },
      { ids: new Set(["notes"]), paths: new Set(["knowledge/notion/b/notes-3.md"]) },
    );
    expect(pages.map((p) => p.path).sort()).toEqual(["knowledge/notion/a/notes-2.md", "knowledge/notion/b/glossary-2.md", "knowledge/notion/b/index-2.md", "knowledge/notion/b/notes-4.md"]);
  });

  it("names a title with no Latin letter by its Notion id, and takes the title from the page, not its cut file name", () => {
    const { pages } = convert({ [`デプロイ ${A}.md`]: "# デプロイ手順\n" });
    expect(pages.map((p) => [p.path, p.title])).toEqual([["knowledge/notion/page-1a2b3c4d.md", "デプロイ手順"]]);
  });
});

describe("a Notion export's links", () => {
  it("follows a link by its path and by its Notion URL, and drops Notion's block anchors", () => {
    const { pages, linksLeft, notionLinks } = convert({
      [`Wiki ${A}.md`]: `# Wiki\n\n[Deploy](Wiki/Deploy%20the%20API%20${B}.md) and [again](https://www.notion.so/acme/Deploy-the-API-${B}?pvs=21#${C}).\n`,
      [`Wiki/Deploy the API ${B}.md`]: `# Deploy the API\n\nBack to [Wiki](../Wiki%20${A}.md), [site](https://example.com/a_b).\n`,
    });
    const p = byPath(pages);
    expect(pageLinks(p["knowledge/notion/wiki.md"]!.body)).toEqual(["wiki/deploy-the-api.md", "wiki/deploy-the-api.md"]);
    expect(pageLinks(p["knowledge/notion/wiki/deploy-the-api.md"]!.body)).toEqual(["../wiki.md", "https://example.com/a_b"]);
    expect({ linksLeft, notionLinks }).toEqual({ linksLeft: [], notionLinks: [] });
  });

  it("matches a name whose accents are written two ways", () => {
    const { pages } = convert({ "Home.md": "# Home\n\n[Café](Caf%C3%A9.md)\n", ["Cafe\u0301.md"]: "# Café\n" });
    expect(pageLinks(byPath(pages)["knowledge/notion/home.md"]!.body)).toEqual(["cafe.md"]);
  });

  it("keeps a link to a Notion page that isn't in the export, and says so", () => {
    const url = `https://www.notion.so/Elsewhere-${D}`;
    const { pages, notionLinks } = convert({ [`Wiki ${A}.md`]: `# Wiki\n\n[Elsewhere](${url}) and ${url}?pvs=4\n` });
    expect(pageLinks(pages[0]!.body)).toEqual([url]);
    expect(notionLinks).toEqual([{ path: "knowledge/notion/wiki.md", urls: [url, `${url}?pvs=4`] }]);
  });

  it("doesn't count a link's text as a link to Notion, where the link now goes to its page", () => {
    const url = `https://www.notion.so/Deploy-${B}`;
    const { pages, notionLinks } = convert({ [`Wiki ${A}.md`]: `# Wiki\n\n[${url}](${url})\n`, [`Deploy ${B}.md`]: "# Deploy\n" });
    expect(byPath(pages)["knowledge/notion/wiki.md"]!.body).toBe(`# Wiki\n\n[${url}](deploy.md)\n`);
    expect(notionLinks).toEqual([]);
  });

  it("follows a link written once and used twice", () => {
    const { pages, linksLeft } = convert({ "Wiki.md": "# Wiki\n\n[one][d], [two][d] and [three](Deploy.md)\n\n[d]: Deploy.md\n", "Deploy.md": "# Deploy\n" });
    expect(byPath(pages)["knowledge/notion/wiki.md"]!.body).toBe("# Wiki\n\n[one][d], [two][d] and [three](deploy.md)\n\n[d]: deploy.md\n");
    expect(linksLeft).toEqual([]);
  });

  it("follows the others where a link is right already, or goes where another came from", () => {
    const { pages, linksLeft } = convert(
      { "Wiki.md": "# Wiki\n\n[o](other.md) [t](Third.md) [n](notes.md) [m](b/notes.md)\n", "other.md": "# other\n", "Third.md": "# Third\n", "notes.md": "# notes\n", "b/notes.md": "# notes\n" },
      { ids: new Set(["notes"]) },
    );
    expect(pageLinks(byPath(pages)["knowledge/notion/wiki.md"]!.body)).toEqual(["other.md", "third.md", "notes-2.md", "b/notes-3.md"]);
    expect(linksLeft).toEqual([]);
  });

  it("links a page that's in already by its file's name, whatever is in it but a # or ?", () => {
    const go = (path: string) => {
      const known = { ids: new Set(["old"]), paths: new Set([path]), notion: new Map([[A, path]]) };
      const r = convert({ [`Old ${A}.md`]: "# Old\n", "DB.csv": `Name,Rel\nx,Old (Old%20${A}.md)\n`, "Note.md": `# Note\n\n[o](Old%20${A}.md)\n` }, known);
      const p = byPath(r.pages);
      return { links: [p["knowledge/notion/db.md"]!, p["knowledge/notion/note.md"]!].map((x) => pageLinks(x.body).map((d) => resolveLink(x.path, d))), left: r.linksLeft, body: p["knowledge/notion/note.md"]!.body };
    };
    for (const path of ["knowledge/R&amp;D (old) page.md", "knowledge/100% café/x.md"]) expect(go(path)).toMatchObject({ links: [[path], [path]], left: [] });
    const hash = go("knowledge/known#page.md");
    expect(hash).toMatchObject({ links: [[], []], body: "# Note\n\no (page not imported)\n" });
    expect(hash.left).toEqual([{ path: "knowledge/notion/note.md", link: `Old ${A}.md`, why: "knowledge/known#page.md has a `#` or `?` in its name, which no link can hold: rename it, then link it" }]);
  });

  it("reads a link's dot segments as a browser does, before what its encoding stands for", () => {
    const { pages } = convert({ "Home.md": "# Home\n\n[x](a%2Fb/../X.md) [y](%2e/a/%2E%2e/100%25.md) [z](a/100%.md)\n", "X.md": "# X\n", "a/X.md": "# aX\n", "100%.md": "# Pct\n", "a/100%.md": "# aPct\n" });
    expect(pageLinks(byPath(pages)["knowledge/notion/home.md"]!.body)).toEqual(["x.md", "pct.md", "a/apct.md"]);
  });

  it("leaves a link in code as it is", () => {
    const code = `\`\`\`md\n[Deploy](Wiki/Deploy%20${B}.md)\n\`\`\``;
    const { pages } = convert({ [`Wiki ${A}.md`]: `# Wiki\n\n${code}\n`, [`Wiki/Deploy ${B}.md`]: "# Deploy\n" });
    expect(byPath(pages)["knowledge/notion/wiki.md"]!.body).toContain(code);
  });

  it("skips a page the repo already has by its Notion id, links to it, and puts its new subpages under it", () => {
    const { pages, skipped } = convert(
      { [`Wiki ${A}.md`]: "# Wiki\n", [`Wiki/New ${B}.md`]: `# New\n\n[Wiki](../Wiki%20${A}.md)\n` },
      { ids: new Set(["handbook"]), paths: new Set(["knowledge/guides/handbook.md"]), notion: new Map([[A, "knowledge/guides/handbook.md"]]) },
    );
    expect(skipped).toEqual([{ from: `Wiki ${A}.md`, path: "knowledge/guides/handbook.md" }]);
    expect(pages.map((p) => [p.path, pageLinks(p.body)])).toEqual([["knowledge/guides/handbook/new.md", ["../handbook.md"]]]);
  });
});

describe("a Notion export's files", () => {
  it("puts an image beside the page that shows it, once, under the upload rules", () => {
    const { pages, left } = convert({
      [`Wiki ${A}.md`]: "# Wiki\n\n![Diagram](Wiki/Untitled%201.png)\n\n![Again](Wiki/Untitled%201.png)\n\n![Other](Wiki/sub/Untitled%201.png)\n",
      "Wiki/Untitled 1.png": png(),
      "Wiki/sub/Untitled 1.png": png(),
    });
    expect(left).toEqual([]);
    expect(pages[0]!.attachments.map((a) => a.path)).toEqual(["knowledge/notion/wiki.assets/untitled-1.png", "knowledge/notion/wiki.assets/untitled-1-2.png"]);
    expect(pages[0]!.attachments[0]!.read().equals(png())).toBe(true);
    expect(pageLinks(pages[0]!.body)).toEqual(["wiki.assets/untitled-1.png", "wiki.assets/untitled-1.png", "wiki.assets/untitled-1-2.png"]);
  });

  it("names a file by what its bytes are", () => {
    const { pages } = convert({ [`Wiki ${A}.md`]: "# Wiki\n\n![x](shot.jpeg)\n", "shot.jpeg": png() });
    expect(pages[0]!.attachments.map((a) => a.path)).toEqual(["knowledge/notion/wiki.assets/shot.png"]);
  });

  it("turns a link to a file it can't take, or that isn't there, into its text, and says why", () => {
    const { pages, left, linksLeft } = convert({
      [`Wiki ${A}.md`]: '# Wiki\n\nRead [the *plan* [v2]](Wiki/plan.docx "Plan"), ![logo](Wiki/logo.svg) and [gone](Wiki/gone.pdf).\n',
      "Wiki/plan.docx": "PK\u0003\u0004",
      "Wiki/logo.svg": "<svg/>",
    });
    expect(pages[0]!.body).toBe("# Wiki\n\nRead the *plan* [v2] (file not imported), logo (file not imported) and gone (file not imported).\n");
    expect(left.map((l) => l.from)).toEqual(["Wiki/plan.docx", "Wiki/logo.svg"]);
    expect(left[0]!.reason).toContain("isn't a PNG, JPEG, GIF, WebP or PDF");
    expect(left[1]!.reason).toContain("can carry script");
    expect(linksLeft).toEqual([{ path: "knowledge/notion/wiki.md", link: "Wiki/gone.pdf", why: "no such file in the export" }]);
  });

  it("names each file no page links, and never one outside the export", () => {
    const { pages, left, linksLeft } = convert({ [`Wiki ${A}.md`]: "# Wiki\n\n[up](../../etc/passwd.pdf)\n", "Wiki/orphan.png": png() });
    expect(left).toEqual([{ from: "Wiki/orphan.png", reason: "no page links it" }]);
    expect(pages[0]!.attachments).toEqual([]);
    expect(linksLeft.map((l) => l.link)).toEqual(["../../etc/passwd.pdf"]);
  });

  it("never reads a file over 5 MiB to refuse it", () => {
    const { left } = convertNotionExport(
      [
        { path: "Wiki.md", size: 30, read: () => Buffer.from("# Wiki\n\n[v](big.pdf)\n") },
        { path: "big.pdf", size: 5 * 1024 * 1024 + 1, read: () => expect.fail("read") },
      ],
      "knowledge/notion",
      none,
    );
    expect(left).toEqual([{ from: "big.pdf", reason: "is over 5 MiB" }]);
  });

  it("reads a file once to refuse it, however many links go to it", () => {
    let reads = 0;
    const text = `# Wiki\n\n${"[v](v.pdf) ".repeat(50)}\n`;
    const { left } = convertNotionExport(
      [
        ...["A.md", "B.md"].map((path): ExportFile => ({ path, size: text.length, read: () => Buffer.from(text) })),
        { path: "v.pdf", size: 4, read: () => (reads++, Buffer.from("nope")) },
      ],
      "knowledge/notion",
      none,
    );
    expect([reads, left.length]).toEqual([1, 1]);
  });

  it("leaves a dead link whose text it can't tell the start of, and still follows the others", () => {
    const text = "[a `[b`](gone.pdf) and [ok](Other.md)\n";
    const { pages, linksLeft } = convert({ "Wiki.md": `# Wiki\n\n${text}`, "Other.md": "# Other\n" });
    expect(byPath(pages)["knowledge/notion/wiki.md"]!.body).toBe(`# Wiki\n\n${text.replace("Other.md", "other.md")}`);
    expect(linksLeft.at(-1)).toEqual({ path: "knowledge/notion/wiki.md", link: "gone.pdf", why: "it leads nowhere, and couldn't be taken out: fix it by hand" });
  });

  it("takes out a dead link with no text, at a line's end", () => {
    const { pages, linksLeft } = convert({ "Wiki.md": "# Wiki\n\nsee [](gone.pdf)\nand [](gone.pdf)\n" });
    expect(pages[0]!.body).toBe("# Wiki\n\nsee (file not imported)\nand (file not imported)\n");
    expect(linksLeft.map((l) => l.why)).toEqual(["no such file in the export", "no such file in the export"]);
  });

  it("takes the image out of a dead link's text, and says the link stays", () => {
    const { pages, linksLeft } = convert({ "Wiki.md": "# Wiki\n\n[![a](gone.png)](gone.pdf) and [![b](https://x.test/b.png)](gone2.pdf)\n" });
    expect(pages[0]!.body).toBe("# Wiki\n\n[a (file not imported)](gone.pdf) and ![b](https://x.test/b.png) (file not imported)\n");
    expect(linksLeft.map((l) => [l.link, l.why])).toEqual([
      ["gone.png", "no such file in the export"],
      ["gone.pdf", "no such file in the export"],
      ["gone2.pdf", "no such file in the export"],
      ["gone.pdf", "it leads nowhere, and couldn't be taken out: fix it by hand"],
    ]);
  });

  it("keeps a page's links as they were where taking one out would make another", () => {
    // Links don't nest, so the outer brackets are text, until the inner link is.
    const text = "[[x](gone.pdf)](Other.md) and [ok](Third.md)\n";
    const { pages, linksLeft } = convert({ "Wiki.md": `# Wiki\n\n${text}`, "Other.md": "# Other\n", "Third.md": "# Third\n" });
    expect(byPath(pages)["knowledge/notion/wiki.md"]!.body).toBe(`# Wiki\n\n${text.replace("Third.md", "third.md")}`);
    expect(linksLeft.map((l) => l.link)).toEqual(["gone.pdf", "gone.pdf"]);
  });

  it("counts a file as linked by a page that's in already, and names one that isn't", () => {
    const files = { [`Wiki ${A}.md`]: "# Wiki\n\n<aside>\n![a](a.png)\n\n</aside>\n", "a.png": png(), "b.png": png() };
    const { left, skipped } = convert(files, { notion: new Map([[A, "knowledge/wiki.md"]]) });
    expect(skipped).toHaveLength(1);
    expect(left).toEqual([{ from: "b.png", reason: "no page links it" }]);
  });

  it("leaves out a page over 1 MiB, and unlinks it", () => {
    const { pages, left, linksLeft } = convert({ [`Wiki ${A}.md`]: `# Wiki\n\n[Big](Big%20${B}.md)\n`, [`Big ${B}.md`]: `# Big\n\n${"x".repeat(1024 * 1024)}` });
    expect(pages.map((p) => p.body)).toEqual(["# Wiki\n\nBig (page not imported)\n"]);
    expect(left).toEqual([{ from: `Big ${B}.md`, reason: "over 1 MiB" }]);
    expect(linksLeft).toEqual([]); // it's in the export, and said above
  });
});

describe("a Notion export's databases", () => {
  const files = {
    [`Wiki ${A}.md`]: `# Wiki\n\n[Runbooks](Wiki/Runbooks%20${B}.csv)\n`,
    [`Wiki/Runbooks ${B}.csv`]: "\ufeffName,Status\nRollback,Live\n",
    [`Wiki/Runbooks ${B}_all.csv`]: `\ufeffName,Status,Tags,Notes,Related\nRollback,Live,"ops, api","a | b\nline *two*",Deploy (https://www.notion.so/Deploy-${D}?pvs=21)\nDeploy,Draft,,,\n`,
    [`Wiki/Runbooks/Rollback ${C}.md`]: `# Rollback\n\nStatus: Live\nTags: ops, api\nNotes: a | b\nline two\nRelated: Deploy (Deploy%20${D}.md)\n\nOwner: this is the page's own text.\n`,
    [`Wiki/Runbooks/Deploy ${D}.md`]: "# Deploy\n\nStatus: Draft\n",
  };

  it("makes a database a page with its whole table, each row linked to its page", () => {
    const { pages, left } = convert(files);
    expect(left).toEqual([]);
    const p = byPath(pages);
    expect(p["knowledge/notion/wiki/runbooks.md"]!.body).toBe(
      [
        "# Runbooks",
        "",
        "| Name | Status | Tags | Notes | Related |",
        "| --- | --- | --- | --- | --- |",
        "| [Rollback](runbooks/rollback.md) | Live | ops, api | a \\| b<br>line \\*two\\* | [Deploy](runbooks/deploy.md) |",
        "| [Deploy](runbooks/deploy.md) | Draft |  |  |  |",
        "",
      ].join("\n"),
    );
    expect(p["knowledge/notion/wiki/runbooks.md"]!.notionId).toBe(B);
    expect(pageLinks(p["knowledge/notion/wiki.md"]!.body)).toEqual(["wiki/runbooks.md"]);
  });

  it("lists a row's properties under its title, takes its tags as labels, and leaves the text after them", () => {
    const row = byPath(convert(files).pages)["knowledge/notion/wiki/runbooks/rollback.md"]!;
    expect(row.body).toBe(
      "# Rollback\n\n- **Status:** Live\n- **Tags:** ops, api\n- **Notes:** a | b<br>line two\n- **Related:** [Deploy](deploy.md)\n\nOwner: this is the page's own text.\n",
    );
    expect(row.labels).toEqual(["ops", "api"]);
  });

  it("takes only its database's columns for properties, a column with a colon in its name too, up to the first blank line", () => {
    const row = (text: string) => byPath(convert({ "DB.csv": "Name,Status,Due: date\nRow,,\n", [`DB/Row ${A}.md`]: `# Row\n\n${text}` }).pages)["knowledge/notion/db/row.md"]!.body;
    expect(row("Note: this is text.\n")).toBe("# Row\n\nNote: this is text.\n");
    expect(row("Due: date: May 1\nStatus:Live\n\nStatus: text\n")).toBe("# Row\n\n- **Due: date:** May 1<br>Status:Live\n\nStatus: text\n");
  });

  it("reads no properties on a page that's in no database", () => {
    expect(only({ [`Note ${A}.md`]: "# Note\n\nStatus: Live\nOwner: me\n" }).body).toBe("# Note\n\nStatus: Live\nOwner: me\n");
  });

  it("doesn't link a row two pages could be", () => {
    const { pages } = convert({ "DB.csv": "Name\nSame\n", [`DB/Same ${A}.md`]: "# Same\n", [`DB/Same ${B}.md`]: "# Same\n" });
    expect(byPath(pages)["knowledge/notion/db.md"]!.body).toContain("| Same |");
  });

  it("links a relation by its page's title, with commas and parentheses in it, and leaves one that leads nowhere", () => {
    const names = [`Deploy, then check (prod) (https://www.notion.so/x-${A}?pvs=21)`, `Notes (https://www.notion.so/x-${B})`, `Gone (https://www.notion.so/x-${C})`].join(", ");
    const { pages } = convert({ "DB.csv": `Name,Related\nRow,"${names}"\n`, [`DB/Row ${D}.md`]: `# Row\n\nRelated: ${names}\n`, [`Deploy ${A}.md`]: "# Deploy, then check (prod)\n", [`Notes ${B}.md`]: "# Notes\n" });
    const p = byPath(pages);
    const gone = `Gone (https://www.notion.so/x-${C})`;
    expect(p["knowledge/notion/db.md"]!.body).toContain(`| [Row](db/row.md) | [Deploy, then check (prod)](deploy-then-check-prod.md), [Notes](notes.md), ${gone} |`);
    expect(p["knowledge/notion/db/row.md"]!.body).toBe(`# Row\n\n- **Related:** [Deploy, then check (prod)](../deploy-then-check-prod.md), [Notes](../notes.md), ${gone}\n`);
  });

  it("keeps a CSV's text as it reads, entities and all", () => {
    const { pages } = convert({ "R&amp;D.csv": "Name,A &lt; B\n&copy; it,R&D &#38; more\n" });
    expect(pages[0]!.body).toBe("# R\\&amp;D\n\n| Name | A \\&lt; B |\n| --- | --- |\n| \\&copy; it | R&D \\&#38; more |\n");
  });

  it("reads a database's CSV once, however many rows have pages", () => {
    const csv = Buffer.from(`Name,Status\n${Array.from({ length: 50 }, (_, i) => `r${i},Live\n`).join("")}`);
    const rows = Array.from({ length: 50 }, (_, i): ExportFile => ({ path: `DB/r${i}.md`, size: 20, read: () => Buffer.from(`# r${i}\n\nStatus: Live\n`) }));
    const parses = vi.spyOn(RegExp.prototype, "exec"); // readCsv's own: the sticky one, once a field
    const run = (n: number) => {
      parses.mockClear();
      convertNotionExport([{ path: "DB.csv", size: csv.length, read: () => csv }, ...rows.slice(0, n)], "k", none);
      return parses.mock.contexts.filter((r) => (r as RegExp).sticky && (r as RegExp).source.includes('""')).length;
    };
    try {
      expect(run(50)).toBe(run(1));
    } finally {
      parses.mockRestore();
    }
  });

  it("links a relation whose title holds what Markdown reads", () => {
    const title = "Fix ] handling [*x*]";
    const { pages } = convert({ "DB.csv": `Name,Related\nRow,${title} (A.md)\n`, "DB/Row.md": `# Row\n\nRelated: ${title} (../A.md)\n`, "A.md": "# Fix \\] handling \\[\\*x\\*\\]\n" });
    const p = byPath(pages);
    expect(pageLinks(p["knowledge/notion/db.md"]!.body)).toEqual(["db/row.md", "fix-handling-x.md"]);
    expect(p["knowledge/notion/db/row.md"]!.body).toBe("# Row\n\n- **Related:** [Fix \\] handling \\[\\*x\\*\\]](../fix-handling-x.md)\n");
  });

  it("shows each CSV value as it was, whatever Markdown its text would be", () => {
    let seed = 7;
    const pick = <T>(of: readonly T[]): T => of[Math.floor(((seed = (seed * 48271) % 2147483647) / 2147483647) * of.length)]!;
    const bits = ["~", "~~", "*", "**", "_", "__", "`", "``", "[", "]", "(", ")", "<", ">", "<b>", "&", "&amp;", "&#38;", "|", "\\", "!", "#", "-", "1.", ":", "@", "a", "b", "word", " ", " ", "/", "^", "$", "=", "https://x.test/a_b_", "www.x.test", "mailto:a_b@example.com", "é", "\"", ",", "'"];
    const values = Array.from({ length: 3000 }, () => Array.from({ length: 1 + Math.floor(seed % 9) }, () => pick(bits)).join("").trim()).filter(Boolean);
    const { pages } = convert({ "DB.csv": `Name,Value\n${values.map((v, i) => `r${i},"${v.replace(/"/g, '""')}"`).join("\n")}\n` });
    const shown: string[] = [];
    const walker = parseGfm(pages[0]!.body).walker();
    for (let e = walker.next(); e; e = walker.next()) if (e.entering && isTableCell(e.node)) shown.push(textIn(e.node));
    expect(shown.slice(2).filter((_, i) => i % 2)).toEqual(values);
  });

  it("writes a row's own cells, however wide another is, and loses none past the header", () => {
    const { pages } = convert({ "DB.csv": "Name,B\nr\ns,1,2\n" });
    expect(pages[0]!.body).toBe("# DB\n\n| Name | B |  |\n| --- | --- | --- |\n| r |\n| s | 1 | 2 |\n");
    const wide = `Name${",c".repeat(3000)}\n${"r\n".repeat(3000)}`;
    expect(convert({ "DB.csv": wide }).pages[0]!.body.length).toBeLessThan(wide.length * 8);
  });

  it("names an empty CSV", () => {
    expect(convert({ "DB.csv": "\ufeff\n" })).toMatchObject({ pages: [], left: [{ from: "DB.csv", reason: "it has no columns" }] });
  });

  it("reads CSV as it's written: quotes, commas and line breaks in a field, and CRLF", () => {
    expect(readCsv('\ufeffa,"b ""q"""\r\n"x,\ny",\r\n')).toEqual([["a", 'b "q"'], ["x,\ny", ""]]);
  });
});

describe("a Notion export's callouts", () => {
  const body = (text: string) => only({ [`Note ${A}.md`]: `# Note\n\n${text}` }).body.slice("# Note\n\n".length);

  it("makes a callout a quote, one in a list or in another too", () => {
    expect(body("<aside>\n💡 Tell **them** first.\n\n- one\n\n</aside>\n\nAfter.\n")).toBe("> 💡 Tell **them** first.\n>\n> - one\n\nAfter.\n");
    expect(body("- item\n    \n    <aside>\n    🚧 Careful.\n    \n    </aside>\n")).toBe("- item\n    \n    > 🚧 Careful.\n");
    expect(body("<aside>\nouter\n\n<aside>\ninner\n\n</aside>\n\n</aside>\n")).toBe("> outer\n>\n> > inner\n");
  });

  it("ends the quote where the callout ends, with text or another callout right under it", () => {
    expect(body("<aside>\none\n</aside>\nafter\n")).toBe("> one\n\nafter\n");
    expect(body("<aside>\none\n</aside>\n<aside>\ntwo\n</aside>\n")).toBe("> one\n\n> two\n");
  });

  it("reads callouts in callouts to a depth, since each is written on every line in it", () => {
    const deep = body(`${"<aside>\n".repeat(400)}x\n${"</aside>\n".repeat(400)}`);
    expect(deep).toContain(`\n${"> ".repeat(10)}<aside>\n`);
    expect(deep).not.toContain("> ".repeat(11));
  });

  it("reads code where CommonMark does: a fence's text that looks like its end, and indented code", () => {
    for (const code of ["```md\n> ```\n<aside>\nx\n</aside>\n```\n", "text\n\n    <aside>\n    x\n    </aside>\n", "- a\n\n  ~~~\n  ```\n  <aside>\n  </aside>\n  ~~~\n"]) expect(body(code)).toBe(code);
    // Right under a callout's start, where CommonMark reads the fence as the callout's HTML.
    expect(body("<aside>\n```html\n<aside>\nx\n</aside>\n```\n</aside>\n")).toBe("> ```html\n> <aside>\n> x\n> </aside>\n> ```\n");
  });

  it("reads a callout of a great many lines, and a database of a great many columns", () => {
    expect(body(`<aside>\n${"x\n".repeat(200_000)}</aside>\n`).length).toBe(200_000 * 4);
    const { pages } = convert({ "DB.csv": `Name${",c".repeat(200_000)}\nr\n`, "DB/r.md": "# r\n\nc: 1\n" });
    expect(byPath(pages)["knowledge/notion/db/r.md"]!.body).toBe("# r\n\n- **c:** 1\n");
  });

  it("leaves one in code, and one that never ends", () => {
    const code = "```html\n<aside>\nx\n</aside>\n```\n";
    expect(body(code)).toBe(code);
    expect(body("<aside>\nx\n")).toBe("<aside>\nx\n");
  });

  it("follows a link inside a callout", () => {
    const { pages } = convert({ [`Note ${A}.md`]: `# Note\n\n<aside>\n💡 See [Deploy](Deploy%20${B}.md).\n\n</aside>\n`, [`Deploy ${B}.md`]: "# Deploy\n" });
    expect(pageLinks(byPath(pages)["knowledge/notion/note.md"]!.body)).toEqual(["deploy.md"]);
  });
});

// What a whole workspace's export looks like, as Notion made one on 2026-12-29 (names and text here are
// made up): uploads in `attachments/<uuid>/`, a database as a page and a CSV with one id, folders told
// apart by a short id, and bare paths where a property holds files.
describe("a whole workspace's export", () => {
  const U = "attachments/0362d956-ba36-4bd7-b09b-7d2df9f22b3c";
  const W = "attachments/1462d956-ba36-4bd7-b09b-7d2df9f22b3d";

  it("makes a database's page and its CSV one page, with what the page says around the table", () => {
    const files = (page: string) => ({ [`HQ/Hub ${A}.md`]: page, [`HQ/Hub ${A}_all.csv`]: "Name\nAcme\n", [`HQ/Hub/Acme ${B}.md`]: "# Acme\n", [`HQ/Home ${C}.md`]: `# Home\n\n[a](Hub%20${A}.md) [b](Hub%20${A}_all.csv)\n` });
    const link = `[Hub](Hub%20${A}_all.csv)`;
    const table = "| Name |\n| --- |\n| [Acme](hub/acme.md) |";
    const hub = (page: string) => byPath(convert(files(page)).pages)["knowledge/notion/hub.md"]!.body;
    expect(hub(`# Hub\n\n${link}`)).toBe(`# Hub\n\n${table}\n`);
    expect(hub(`# Hub\n\nOur clients, see [Home](Home%20${C}.md).\n\n${link}\n\nAfter.\n`)).toBe(`# Hub\n\nOur clients, see [Home](home.md).\n\n${table}\n\nAfter.\n`);
    // Words beside the link stay, and the table comes after them.
    const beside = (own: string) => `# Hub\n\n[Warning](https://x.test) keep backups ${own}\n`;
    expect(hub(beside(link))).toBe(`${beside("[Hub](hub.md)")}\n${table}\n`);
    expect(hub("# Hub\n\nNo link.\n")).toBe(`# Hub\n\nNo link.\n\n${table}\n`);
    const { pages } = convert(files(`# Hub\n\n${link}`));
    expect(pages.map((p) => p.path)).toEqual(["knowledge/notion/home.md", "knowledge/notion/hub.md", "knowledge/notion/hub/acme.md"]);
    expect(pageLinks(pages[0]!.body)).toEqual(["hub.md", "hub.md"]);
  });

  it("names a database's page that's too big, and keeps its table", () => {
    const { pages, left } = convert({ [`Hub ${A}.md`]: `# Hub\n\n${"x".repeat(1024 * 1024)}`, [`Hub ${A}_all.csv`]: "Name\nAcme\n" });
    expect(pages.map((p) => p.body)).toEqual(["# Hub\n\n| Name |\n| --- |\n| Acme |\n"]);
    expect(left).toEqual([{ from: `Hub ${A}.md`, reason: "over 1 MiB" }]);
  });

  it("pairs a database's page and CSV by their id where a view gave them two names, under the page's", () => {
    const { pages } = convert({ [`Bugs ${A}.md`]: `# Bugs\n\n[Bugs](QA%20csv%20${A}_all.csv)\n`, [`QA csv ${A}_all.csv`]: "Name,Shot\nOne,attachments/u/a.png\n", [`Bugs/One ${B}.md`]: "# One\n\nShot: ../attachments/u/a.png\n", "attachments/u/a.png": png() });
    expect(pages.map((p) => [p.path, p.title])).toEqual([["knowledge/notion/bugs.md", "Bugs"], ["knowledge/notion/bugs/one.md", "One"]]);
    expect(pages.map((p) => p.body)).toEqual(["# Bugs\n\n| Name | Shot |\n| --- | --- |\n| [One](bugs/one.md) | a.png |\n", "# One\n\n- **Shot:** [a.png](one.assets/a.png)\n"]);
  });

  it("keeps a database's page where its CSV can't be one", () => {
    const { pages, left } = convert({ [`Hub ${A}.md`]: "# Hub\n\nWords.\n", [`Hub ${A}_all.csv`]: "\n" });
    expect(pages.map((p) => p.body)).toEqual(["# Hub\n\nWords.\n"]);
    expect(left).toEqual([{ from: `Hub ${A}_all.csv`, reason: "it has no columns" }]);
  });

  it("links the files a property holds, on the row's page, and names them in the table", () => {
    const value = `../${U}/Shot_1,_a%20(2).png, ../${W}/call.mp4`;
    const { pages, left } = convert({
      [`DB ${A}_all.csv`]: `Name,Examples,Note\nRow,"${value.replace(/\.\.\//g, "")}",a/b.png\nLost,${U}/plain.png,\n`,
      [`DB/Row ${B}.md`]: `# Row\n\nExamples: ${value}\nNote: a/b.png\n`,
      [`${U}/Shot_1,_a (2).png`]: png(),
      [`${U}/plain.png`]: png(),
      [`${W}/call.mp4`]: "\0\0ftyp",
    });
    const p = byPath(pages);
    expect(p["knowledge/notion/db/row.md"]!.body).toBe("# Row\n\n- **Examples:** [Shot_1,\\_a (2).png](row.assets/shot-1-a-2.png), call.mp4 (file not imported)\n- **Note:** a/b.png\n");
    expect(p["knowledge/notion/db.md"]!.body).toBe("# DB\n\n| Name | Examples | Note |\n| --- | --- | --- |\n| [Row](db/row.md) | Shot_1,\\_a (2).png, call.mp4 | a/b.png |\n| Lost | [plain.png](db.assets/plain.png) |  |\n");
    expect(p["knowledge/notion/db.md"]!.attachments.map((a) => a.path)).toEqual(["knowledge/notion/db.assets/plain.png"]);
    expect(left).toEqual([{ from: `${W}/call.mp4`, reason: "isn't a PNG, JPEG, GIF, WebP or PDF" }]);
  });

  it("takes an uploaded CSV or Markdown file for a file, not a database or a page", () => {
    const { pages, left } = convert({ [`Home ${A}.md`]: `# Home\n\n[data](${U}/data.csv) [doc](${W}/doc.md)\n`, [`${U}/data.csv`]: "a,b\n1,2\n", [`${W}/doc.md`]: "# Doc\n" });
    expect(pages.map((p) => p.body)).toEqual(["# Home\n\ndata (file not imported) doc (file not imported)\n"]);
    expect(left.map((l) => l.from)).toEqual([`${U}/data.csv`, `${W}/doc.md`]);
  });

  it("tells folders of one title apart by their short id, and passes over a folder that is only an id", () => {
    const { pages } = convert({ [`HQ/${D}/Notes ${A}.md`]: "# Notes\n", [`HQ/${D}/Notes ${B}.md`]: "# Notes\n", [`HQ/${D}/Notes 2a2b-5062/Sub ${C}.md`]: "# Sub\n", "Other/x.md": "# x\n" });
    expect(pages.map((p) => p.path)).toEqual(["knowledge/notion/other/x.md", "knowledge/notion/hq/notes.md", "knowledge/notion/hq/notes-2.md", "knowledge/notion/hq/notes-2/sub.md"]);
  });

  it("finds a row's database by its title and properties where the folder's name doesn't say", () => {
    const { pages } = convert({
      [`Untitled Database ${A}_all.csv`]: "Name,Status\nOne,x\nBoth,x\n",
      [`Untitled Database ${B}_all.csv`]: "Task,Due\nTwo,x\nBoth,x\n",
      [`Untitled/One ${C}.md`]: "# One\n\nStatus: Live\n",
      [`Untitled/Two ${D}.md`]: "# Two\n\nDue: May\n",
      [`Untitled/Both ${"5".repeat(32)}.md`]: "# Both\n\nDue: June\n",
      [`Untitled/Text ${"6".repeat(32)}.md`]: "# Text\n\nStatus: a page's own words\n",
    });
    expect(pages.filter((p) => p.path.includes("/untitled/")).map((p) => p.body.slice(p.body.indexOf("\n\n") + 2))).toEqual(["- **Due:** June\n", "- **Status:** Live\n", "Status: a page's own words\n", "- **Due:** May\n"]);
  });

  it("lists a property with no name, which the CSV calls Property, by its value", () => {
    const { pages } = convert({ [`DB ${A}_all.csv`]: "Name,Property,Area\nRow,Low,x\n", [`DB/Row ${B}.md`]: "# Row\n\n: Low\nArea: x\n" });
    expect(byPath(pages)["knowledge/notion/db/row.md"]!.body).toBe("# Row\n\n- Low\n- **Area:** x\n");
  });

  it("puts text under an empty bullet back in it, where Notion's blank line made it code", () => {
    const page = (text: string) => only({ [`Home ${A}.md`]: `# Home\n\n${text}` }).body.slice("# Home\n\n".length);
    expect(page("- \n    \n    One\n    \n    Two\n    \n1. \n    \n    - Three\n")).toBe("- \n    One\n    \n    Two\n    \n1. \n    - Three\n");
    for (const same of ["```\n- \n    \n    x\n```\n", "- \n\nAfter\n", "- one\n    \n    two\n"]) expect(page(same)).toBe(same);
  });

  it("does so for an empty bullet in another, in a callout, and around one", () => {
    const page = (text: string) => only({ [`Home ${A}.md`]: `# Home\n\n${text}` }).body.slice("# Home\n\n".length);
    expect(page("- \n    \n    One\n    \n    - \n        \n        Two\n        \n        1. \n            \n            Three\n")).toBe("- \n    One\n    \n    - \n        Two\n        \n        1. \n            Three\n");
    expect(page("<aside>\nMind\n\n- \n    \n    One\n\n</aside>\n")).toBe("> Mind\n>\n> - \n>     One\n");
    expect(page("<aside>\nMind\n\n</aside>\n- \n    \n    One\n    \n    - \n        \n        Two\n")).toBe("> Mind\n\n- \n    One\n    \n    - \n        Two\n");
    expect(page("- \n    \n    <aside>\n    Mind\n\n    </aside>\n")).toBe("- \n    > Mind\n");
  });

  it("reads a page of empty bullets in one another a bounded number of times", () => {
    const deep = Array.from({ length: 40 }, (_, i) => `${"    ".repeat(i)}- \n${"    ".repeat(i + 1)}\n`).join("") + `${"    ".repeat(40)}End\n`;
    const { body } = only({ [`Home ${A}.md`]: `# Home\n\n${deep}` });
    expect(body.split("\n").filter((l) => l !== "" && !l.trim()).length).toBe(30);
  });

  it("follows a link Notion wrote with a bare #, and passes over one with no address", () => {
    const { pages, linksLeft } = convert({ [`Home ${A}.md`]: `# Home\n\n[i](Home/Issue%20#1%20${B}.md) [e]() [j](Home/Issue%20#1%20${B}.md#part)\n`, [`Home/Issue #1 ${B}.md`]: "# Issue #1\n" });
    expect(pageLinks(pages[0]!.body)).toEqual(["home/issue-1.md", "", "home/issue-1.md"]);
    expect(linksLeft).toEqual([]);
  });

  it("says a link to Notion's own screens isn't one it could bring", () => {
    const { pages, linksLeft } = convert({ [`Home ${A}.md`]: "# Home\n\n[ask](/?target=guest) now\n" });
    expect(pages[0]!.body).toBe("# Home\n\nask (link not imported) now\n");
    expect(linksLeft).toEqual([{ path: "knowledge/notion/home.md", link: "/?target=guest", why: "it isn't in the export" }]);
  });

  it("takes the metadata off a photo stored upright, and refuses one that needs it to be shown so", () => {
    const at = (orientation: number | null) => {
      const { pages, left } = convert({ [`Home ${A}.md`]: `# Home\n\n![p](${U}/p.jpeg)\n`, [`${U}/p.jpeg`]: jpeg(exif(orientation), segment(0xed, Buffer.from("Photoshop 3.0"))) });
      return { bytes: pages[0]!.attachments[0]?.read(), left: left.map((l) => l.reason) };
    };
    for (const upright of [1, null]) {
      expect(at(upright).left).toEqual([]);
      expect(at(upright).bytes!.equals(jpeg())).toBe(true);
    }
    expect(at(6)).toEqual({ bytes: undefined, left: [expect.stringContaining("carries metadata")] });
  });
});

describe("picking sections of an export", () => {
  const files = {
    [`HQ/${D}/Team ${A}.md`]: `# Team\n\n[Wiki](Team/Wiki%20${B}.md) [Pay](Team/Pay%20${C}.md)\n`,
    [`HQ/${D}/Team/Wiki ${B}.md`]: `# Wiki\n\n[Pay](Pay%20${C}.md) [Runbook](Wiki/Runbook%20${"5".repeat(32)}.md) [Team](../Team%20${A}.md)\n`,
    [`HQ/${D}/Team/Wiki/Runbook ${"5".repeat(32)}.md`]: "# Runbook\n\n![x](../../../../attachments/u/x.png)\n",
    [`HQ/${D}/Team/Wiki/Tasks ${"6".repeat(32)}_all.csv`]: "Name\nDo\n",
    [`HQ/${D}/Team/Wiki/Tasks/Do ${"7".repeat(32)}.md`]: "# Do\n",
    [`HQ/${D}/Team/Pay ${C}.md`]: "# Pay\n",
    [`HQ/${D}/Team/Pay/Tasks ${"8".repeat(32)}.md`]: "# Tasks\n",
    "attachments/u/x.png": png(),
    "attachments/u/pay.png": png(),
  };
  const picked = (pick: Pick) => {
    const r = convert(files, {}, pick);
    return { paths: r.pages.map((p) => p.path.slice("knowledge/notion/".length)), notPicked: r.notPicked, left: r.left, pages: byPath(r.pages), notion: r.notionLinks };
  };

  it("takes one page and all under it, puts it at the top, and links the rest where it still is, in Notion", () => {
    const r = picked({ only: ["Wiki"] });
    expect(r).toMatchObject({ paths: ["wiki.md", "wiki/runbook.md", "wiki/tasks.md", "wiki/tasks/do.md"], notPicked: 3, left: [] });
    expect(pageLinks(r.pages["knowledge/notion/wiki.md"]!.body)).toEqual([`https://www.notion.so/${C}`, "wiki/runbook.md", `https://www.notion.so/${A}`]);
    expect(r.notion).toEqual([{ path: "knowledge/notion/wiki.md", urls: [`https://www.notion.so/${C}`, `https://www.notion.so/${A}`] }]);
  });

  it("skips every page and folder of a name, with all under it", () => {
    expect(picked({ skip: ["tasks", "Team/Pay"] })).toMatchObject({ paths: ["hq/team.md", "hq/team/wiki.md", "hq/team/wiki/runbook.md"], notPicked: 4 });
    expect(picked({ only: ["HQ/Team/Wiki"], skip: ["Tasks"] }).paths).toEqual(["wiki.md", "wiki/runbook.md"]);
  });

  it("skips a name wherever it is, at the top too", () => {
    const all = { [`Tasks ${A}.md`]: "# Tasks\n", [`Team ${B}.md`]: "# Team\n", [`Team/Tasks ${C}.md`]: "# Tasks\n", [`Team/Tasks/Do ${D}.md`]: "# Do\n" };
    expect(convert(all, {}, { skip: ["Tasks"] }).pages.map((p) => p.title)).toEqual(["Team"]);
    expect(convert(all, {}, { only: ["Team"], skip: ["Tasks"] }).pages.map((p) => p.title)).toEqual(["Team"]);
    expect(convert(all, {}, { only: ["Tasks"] }).pages.map((p) => p.path)).toEqual(["knowledge/notion/tasks.md"]);
  });

  it("reads a row's properties where its database isn't picked", () => {
    const db = { [`Team ${A}.md`]: "# Team\n", [`Team/DB ${B}_all.csv`]: "Name,Tags,File\nRow,ops,attachments/u/x.png\nTwo,ops,\n", [`Team/DB/Row ${C}.md`]: "# Row\n\nTags: ops\nFile: ../../attachments/u/x.png\n", [`Team/DB/Two ${D}.md`]: "# Two\n\nTags: ops\n", "attachments/u/x.png": png() };
    const { pages, notPicked } = convert(db, {}, { only: ["DB/Row"] });
    expect(pages).toMatchObject([{ path: "knowledge/notion/row.md", labels: ["ops"], body: "# Row\n\n- **Tags:** ops\n- **File:** [x.png](row.assets/x.png)\n", attachments: [{ path: "knowledge/notion/row.assets/x.png" }] }]);
    expect(notPicked).toBe(3);
    // And a database's table links only the rows that came with it.
    const table = convert(db, {}, { skip: ["Two"] }).pages.find((p) => p.title === "DB")!.body;
    expect(table).toContain("| [Row](db/row.md) | ops |");
    expect(table).toContain("| Two | ops |");
  });

  it("links a relation to a page that isn't picked in Notion, and says where one can't be", () => {
    const rel = (up: string) => `Plan, B (${up}Plans/Plan%20${C}.md), Old (${up}Plans/Old.md)`;
    const db = { [`DB ${A}_all.csv`]: `Name,Rel\nRow,"${rel("")}"\n`, [`DB/Row ${B}.md`]: `# Row\n\nRel: ${rel("../")}\n`, [`Plans ${D}.md`]: "# Plans\n", [`Plans/Plan ${C}.md`]: "# Plan, B\n", "Plans/Old.md": "# Old\n" };
    const at = byPath(convert(db, {}, { skip: ["Plans"] }).pages);
    const to = `[Plan, B](https://www.notion.so/${C}), Old (page not imported)`;
    expect(at["knowledge/notion/db.md"]!.body).toBe(`# DB\n\n| Name | Rel |\n| --- | --- |\n| [Row](db/row.md) | ${to} |\n`);
    expect(at["knowledge/notion/db/row.md"]!.body).toBe(`# Row\n\n- **Rel:** ${to}\n`);
    // A file in someone's own words is no relation.
    const words = "Read this first (README.md)";
    const own = byPath(convert({ [`DB ${A}_all.csv`]: `Name,Note\nRow,${words}\n`, [`DB/Row ${B}.md`]: `# Row\n\nNote: ${words}\n` }).pages);
    expect([own["knowledge/notion/db.md"]!.body.includes(`| ${words} |`), own["knowledge/notion/db/row.md"]!.body]).toEqual([true, `# Row\n\n- **Note:** ${words}\n`]);
  });

  it("refuses a name that's nowhere, or that --only could mean two of", () => {
    expect(() => picked({ only: ["Wikis"] })).toThrow("--only `Wikis` names no page or folder of the export");
    expect(() => picked({ skip: ["Wikis"] })).toThrow("--skip `Wikis` names no page or folder of the export");
    expect(() => picked({ only: ["Tasks"] })).toThrow("--only `Tasks` could be HQ/Team/Pay/Tasks or HQ/Team/Wiki/Tasks: give more of its path");
  });
});

describe("a database as a collection", () => {
  const E = "5".repeat(32);
  const room: Room = { max: 50, taken: new Set() };
  const csv = 'Name,Severity,Started,Runbook,Cause\nQueue stuck,sev1,"October 12, 2026",Fix (Fix%20' + D + '.md),A poison message\nSlow logins,sev3,"March 3, 2026",,\n';
  const files = {
    [`Home ${A}.md`]: `# Home\n\n[All](Incidents%20${B}.csv) [One](Incidents/Queue%20stuck%20${C}.md)\n`,
    [`Incidents ${B}_all.csv`]: csv,
    [`Incidents/Queue stuck ${C}.md`]: `# Queue stuck\n\nSeverity: sev1\nStarted: October 12, 2026\nRunbook: Fix (../Fix%20${D}.md)\nCause: A poison message\n\nWe drained it. [Back](../Incidents%20${B}.csv)\n`,
    [`Incidents/Slow logins ${E}.md`]: "# Slow logins\n\nSeverity: sev3\nStarted: March 3, 2026\n",
    [`Fix ${D}.md`]: "# Fix\n",
  };
  const db = (over: Record<string, string | null>, known: Partial<KnownPages> = {}, pick: Pick = {}, r = room) => {
    const all = Object.fromEntries(Object.entries({ ...files, ...over }).filter((e): e is [string, string] => e[1] !== null));
    return convert(all, known, pick, r);
  };
  const why = (r: ReturnType<typeof db>) => ({ tables: r.tables.length, flat: r.flat.map((f) => f.why), paths: r.pages.map((p) => p.path.slice("knowledge/notion/".length)).filter((p) => p.startsWith("incidents")) });

  it("puts its columns on its pages, its page first in their folder, and says what doesn't fit there still", () => {
    const { pages, tables, flat, linksLeft } = db({});
    const at = byPath(pages);
    expect(flat).toEqual([]);
    expect(linksLeft).toEqual([]);
    expect(tables).toEqual([
      {
        path: "knowledge/notion/incidents",
        fields: [
          { name: "severity", type: "select", options: ["sev1", "sev3"] },
          { name: "started", type: "date" },
          { name: "cause", type: "text" },
        ],
      },
    ]);
    expect(at["knowledge/notion/incidents/index.md"]).toMatchObject({ id: "incidents", title: "Incidents", body: "# Incidents\n\nEach page in this folder is a row of it.\n" });
    const row = at["knowledge/notion/incidents/queue-stuck.md"]!;
    expect(row.fields).toEqual({ severity: "sev1", started: "2026-10-12", cause: "A poison message" });
    expect(row.body).toBe("# Queue stuck\n\n- **Runbook:** [Fix](../fix.md)\n\nWe drained it. [Back](index.md)\n");
    // One with nothing left to say has no list.
    expect(at["knowledge/notion/incidents/slow-logins.md"]).toMatchObject({ fields: { severity: "sev3", started: "2026-03-03" }, body: "# Slow logins\n" });
    expect(pageLinks(at["knowledge/notion/home.md"]!.body)).toEqual(["incidents/index.md", "incidents/queue-stuck.md"]);
  });

  it("keeps the database's own words, with that line where its table was", () => {
    const { pages } = db({ [`Incidents ${B}.md`]: `# Incidents\n\nWhat went wrong.\n\n[Incidents](Incidents%20${B}_all.csv)\n\nAsk ops.\n` });
    expect(byPath(pages)["knowledge/notion/incidents/index.md"]!.body).toBe("# Incidents\n\nWhat went wrong.\n\nEach page in this folder is a row of it.\n\nAsk ops.\n");
  });

  it("stays a table on its page where that would lose something, and says why", () => {
    const flat = (reason: string) => ({ tables: 0, flat: [expect.stringContaining(reason)], paths: expect.arrayContaining(["incidents.md"]) });
    // A row with no page of its own.
    expect(why(db({ [`Incidents/Slow logins ${E}.md`]: null }))).toEqual(flat("not every row"));
    // A page under a row would be a row that says nothing.
    expect(why(db({ [`Incidents/Slow logins/Notes ${"6".repeat(32)}.md`]: "# Notes\n" }))).toEqual(flat("pages under"));
    // What the table says and no page does.
    expect(why(db({ [`Incidents ${B}_all.csv`]: csv.replace(',"March 3, 2026",,\n', ',"March 3, 2026",,A slow disk\n') }))).toEqual(flat("something of `Cause` that no page"));
    expect(why(db({ [`Incidents ${B}_all.csv`]: csv.replace("sev3", "sev2") }))).toEqual(flat("something of `Severity` that no page"));
    // A row of another database of that name, whose page is in the same folder.
    expect(why(db({ [`Incidents/Slow logins ${E}.md`]: null, [`Incidents/Payroll ${E}.md`]: "# Payroll\n\nSeverity: sev3\nStarted: March 3, 2026\n" }))).toEqual(flat("aren't the ones its table lists"));
    // Nothing a field can hold.
    expect(why(db({ [`Incidents ${B}_all.csv`]: "Name,Runbook\nQueue stuck,https://x.example/a\nSlow logins,\n", [`Incidents/Queue stuck ${C}.md`]: "# Queue stuck\n\nRunbook: https://x.example/a\n", [`Incidents/Slow logins ${E}.md`]: "# Slow logins\n" }))).toEqual(flat("no column"));
    // A row that would be the folder's first page.
    expect(why(db({ [`Incidents/Slow logins ${E}.md`]: "# Readme\n\nSeverity: sev3\nStarted: March 3, 2026\n", [`Incidents ${B}_all.csv`]: csv.replace("Slow logins", "Readme") }))).toEqual(flat("first page"));
    // No room in the config, or one there for that folder.
    expect(why(db({}, {}, {}, { max: 0, taken: new Set() }))).toEqual(flat("the config has as many"));
    expect(why(db({}, {}, {}, { max: 50, taken: new Set(["knowledge/notion/incidents"]) }))).toEqual(flat("already has"));
    // A page of the repo's own in the folder, which a Mac's disk takes for one written otherwise.
    expect(why(db({}, { paths: new Set(["knowledge/notion/Incidents/mine.md"]) }))).toEqual(flat("pages under"));
    expect(why(db({}, { paths: new Set(["knowledge/notion/incidents/mine.md"]) }))).toEqual(flat("pages under"));
  });

  it("is one where its pages say more than its table: people, whom the CSV leaves out", () => {
    const people = { [`Incidents ${B}_all.csv`]: 'Name,Severity,Assignee\nQueue stuck,sev1,\nSlow logins,sev3,\n', [`Incidents/Queue stuck ${C}.md`]: "# Queue stuck\n\nSeverity: sev1\nAssignee: Ana\n", [`Incidents/Slow logins ${E}.md`]: "# Slow logins\n\nSeverity: sev3\nAssignee: Bo, Ana\n" };
    const { tables, pages, flat } = db(people);
    expect(flat).toEqual([]);
    expect(tables[0]!.fields.map((f) => [f.name, f.type])).toEqual([["severity", "select"], ["assignee", "text"]]);
    expect(byPath(pages)["knowledge/notion/incidents/slow-logins.md"]!.fields).toEqual({ severity: "sev3", assignee: "Bo, Ana" });
  });

  it("leaves a value of several lines on its page whole, where the CSV has it as one", () => {
    // Notion writes its next lines under the property's, and a blank one between two paragraphs ends the properties.
    const long = { [`Incidents ${B}_all.csv`]: 'Name,Severity,Notes\nQueue stuck,sev1,"First.\n\n- one\n- two"\nSlow logins,sev3,Short\n', [`Incidents/Queue stuck ${C}.md`]: "# Queue stuck\n\nSeverity: sev1\nNotes: First.\n\n- one\n- two\n", [`Incidents/Slow logins ${E}.md`]: "# Slow logins\n\nSeverity: sev3\nNotes: Short\n" };
    const { tables, pages, flat } = db(long);
    expect(flat).toEqual([]);
    // Its first line alone would be the field, and the rest a list of its own: so it's none.
    expect(tables[0]!.fields.map((f) => f.name)).toEqual(["severity"]);
    expect(byPath(pages)["knowledge/notion/incidents/queue-stuck.md"]!.body).toBe("# Queue stuck\n\n- **Notes:** First.\n\n- one\n- two\n");
    expect(byPath(pages)["knowledge/notion/incidents/slow-logins.md"]!.body).toBe("# Slow logins\n\n- **Notes:** Short\n");
  });

  /** A database of `rows`, each its title, its cells and its page's text under the title, with tables on. */
  const made = (header: string, rows: [title: string, cells: string, text: string][], more: Record<string, string | Buffer> = {}) => {
    const id = (i: number) => String(i + 1).repeat(32).slice(0, 32);
    const r = convert({ [`DB ${A}_all.csv`]: `Name,${header}\n${rows.map(([t, c]) => `${t},${c}`).join("\n")}\n`, ...Object.fromEntries(rows.map(([t, , text], i) => [`DB/${t} ${id(i)}.md`, `# ${t}\n\n${text}\n`])), ...more }, {}, {}, room);
    return { ...r, row: (n: number) => r.pages.find((p) => p.from.endsWith(`${id(n)}.md`))! };
  };

  it("takes each value from its own row, and no line of another value, or of the page's own text, for one", () => {
    // A note whose second line starts as another property does: that column stays in the list, where both lines are.
    const note = made("Notes,Status,Team", [["Fix login", '"Waiting on them.\nStatus: blocked by a release",Open,Web', "Notes: Waiting on them.\nStatus: blocked by a release\nStatus: Open\nTeam: Web\n\nBody."], ["Ship docs", ",Done,Docs", "Status: Done\nTeam: Docs"]]);
    expect(note.tables[0]!.fields).toEqual([{ name: "team", type: "text" }]);
    expect(note.row(0).body).toBe("# Fix login\n\n- **Notes:** Waiting on them.\n- **Status:** blocked by a release\n- **Status:** Open\n\nBody.\n");
    // Nor for a person's name, which the CSV doesn't have to hold it to.
    const person = made("Notes,Assignee,Team", [["One", '"Waiting.\nAssignee: not yet",,Web', "Notes: Waiting.\nAssignee: not yet\nTeam: Web"], ["Two", ",,Docs", "Assignee: Ana\nTeam: Docs"]]);
    expect(person.tables[0]!.fields.map((f) => f.name)).toEqual(["team"]);
    expect(person.row(1).body).toBe("# Two\n\n- **Assignee:** Ana\n");
    // Nor the page's first words, for a column the CSV has nothing in: a name is one, and a sentence or a number isn't.
    for (const words of ["Owner: whoever is on call this week.", "Owner: 5", "Owner: the one of us who was last to leave"]) {
      const blank = made("Status,Owner", [["One", "Open,", "Status: Open"], ["Two", ",", words]]);
      expect([blank.tables[0]!.fields.map((f) => f.name), blank.row(1).fields]).toEqual([["status"], undefined]);
    }
    // One said twice stays where both are.
    const twice = made("Status,Assignee", [["One", "Open,", "Status: Open\nAssignee: Ana\nAssignee: Bo"]]);
    expect([twice.row(0).fields, twice.row(0).body]).toEqual([{ status: "Open" }, "# One\n\n- **Assignee:** Ana\n- **Assignee:** Bo\n"]);
    // Two columns of one name, one of them empty: a page's line could be either's, and here is the first of a note's.
    const pair = made("Note,Note ,Team", [["One", ",,Web", "Team: Web"], ["Two", '"A\n\nB",,Docs', "Team: Docs\nNote: A\n\nB"]]);
    expect(pair.tables[0]!.fields.map((f) => f.name)).toEqual(["team"]);
    expect(pair.row(1).body).toBe("# Two\n\n- **Note:** A\n\nB\n");
    // The page's first words, where the CSV says it has no such value.
    const own = made("Status,Team", [["One", ",Web", "Status: we wait on them, for now.\nTeam: Web"], ["Two", "Done,Docs", "Status: Done\nTeam: Docs"]]);
    expect(own.tables[0]!.fields.map((f) => f.name)).toEqual(["team"]);
    // Two columns alike but for a space.
    const alike = made("Status,Status ,Team", [["One", "Open,Late,Web", "Status: Open\nStatus: Late\nTeam: Web"]]);
    expect(alike.tables[0]!.fields.map((f) => f.name)).toEqual(["team"]);
    expect(alike.row(0).body).toBe("# One\n\n- **Status:** Open\n- **Status:** Late\n");
  });

  it("looks for what a page doesn't say on that page alone, and not by its letters anywhere", () => {
    for (const elsewhere of ["See ticket 512.", "Points: 5"]) {
      const r = made("Status,Points", [["Fix login", "Open,5", "Status: Open"], ["Ship docs", "Done,3", `Status: Done\nPoints: 3\n\n${elsewhere}`]]);
      expect([r.tables, r.flat.map((f) => f.why)]).toEqual([[], ["its table says something of `Points` that no page of it does"]]);
    }
    expect(made("Status,Points", [["Fix login", "Open,5", "Status: Open\n\nIt took 512 tries."]]).tables).toEqual([]);
    // But for the way up from where the page is, in a note with a file in it.
    const filed = made("Note,Team", [["One", '"See attachments/u/a.zip\n\nthen that",Web', "Team: Web\nNote: See ../attachments/u/a.zip\n\nthen that"]]);
    expect([filed.flat, filed.tables[0]?.fields.map((f) => f.name)]).toEqual([[], ["team"]]);
    // A sign, which is all that tells two values apart.
    for (const [csv, page] of [["-5", "5"], [">10", "<10"], ["\u2705 Done", "Done"]]) expect(made("Delta,Team", [["One", `${csv},Web`, `Delta: ${page}\nTeam: Web`]]).tables).toEqual([]);
    // The rest of a note, on another page.
    expect(made("Status,Notes", [["One", 'Open,"First.\n\nThen."', "Status: Open\nNotes: First."], ["Two", "Done,", "Status: Done\n\nFirst. Then."]]).flat.map((f) => f.why)).toEqual(["its table says something of `Notes` that no page of it does"]);
    // A cell past the last column.
    expect(made("Status", [["One", "Open,EXTRA", "Status: Open"]]).flat.map((f) => f.why)).toEqual(["its table has cells past its last column"]);
  });

  it("tells rows of one name apart by what they say, or stays a table", () => {
    const two = made("Status,Due", [["Sync", 'Done,"March 3, 2026"', "Status: Done\nDue: March 3, 2026"], ["Sync", 'Open,"June 1, 2026"', "Status: Open\nDue: June 1, 2026"]]);
    expect([two.row(0).fields, two.row(1).fields]).toEqual([{ status: "Done", due: "2026-03-03" }, { status: "Open", due: "2026-06-01" }]);
    // A long note, which a page has in its text, says no more than the rest which is whose.
    const noted = made("Status,Notes", [["Sync", 'Done,"One.\n\nTwo."', "Status: Open\nNotes: Three.\n\nFour."], ["Sync", 'Open,"Three.\n\nFour."', "Status: Done\nNotes: One.\n\nTwo."]]);
    expect([noted.row(0), noted.row(1)].map((p) => [p.fields, p.body])).toEqual([[{ status: "Open" }, "# Sync\n\n- **Notes:** Three.\n\nFour.\n"], [{ status: "Done" }, "# Sync\n\n- **Notes:** One.\n\nTwo.\n"]]);
    // The one a page says the most of, where more than one would do.
    const more = made("Status,Team", [["Sync", ",Web", "Status: Open\nTeam: Web"], ["Sync", "Open,Web", "Team: Web"]]);
    expect([more.row(0), more.row(1)].map((p) => [p.fields, p.body])).toEqual([[{ status: "Open", team: "Web" }, "# Sync\n"], [{ team: "Web" }, "# Sync\n"]]);
    const crossed = made("Status,Due", [["Sync", 'Done,"March 3, 2026"', "Status: Done\nDue: June 1, 2026"], ["Sync", 'Open,"June 1, 2026"', "Status: Open\nDue: March 3, 2026"]]);
    expect([crossed.tables, crossed.flat.map((f) => f.why)]).toEqual([[], ["two of its rows have one name, and which page is whose can't be told"]]);
  });

  it("leaves a value of several paragraphs whole with a slash in it, and follows a relation from either side", () => {
    const r = made("Notes,Next,Team", [["One", '"see a/b\n\nthen c/d","Two (DB/Two%20' + "2".repeat(32) + '.md)",Web', `Notes: see a/b\nNext: Two (Two%20${"2".repeat(32)}.md)\nTeam: Web\n\nthen c/d`], ["Two", ",,Docs", "Team: Docs"]]);
    // Its next paragraph isn't under it here, so the page doesn't say it as the table does.
    expect(r.flat.map((f) => f.why)).toEqual(["its table says something of `Notes` that no page of it does"]);
    const whole = made("Notes,Next,Team", [["One", '"see a/b\n\nthen c/d","Two (DB/Two%20' + "2".repeat(32) + '.md)",Web', `Team: Web\nNext: Two (Two%20${"2".repeat(32)}.md)\nNotes: see a/b\n\nthen c/d`], ["Two", ",,Docs", "Team: Docs"]]);
    expect(whole.tables[0]!.fields.map((f) => f.name)).toEqual(["team"]);
    expect(whole.row(0).body).toBe("# One\n\n- **Next:** [Two](two.md)\n- **Notes:** see a/b\n\nthen c/d\n");
    // A link in the text would show as it's written.
    expect(made("Kind,Team", [["One", "[a](b),Web", "Kind: [a](b)\nTeam: Web"]]).tables[0]!.fields.map((f) => f.name)).toEqual(["team"]);
    // A slash alone is text.
    expect(made("Kind", [["One", "CI/CD", "Kind: CI/CD"]]).row(0).fields).toEqual({ kind: "CI/CD" });
  });

  it("puts no copy of a row's picture beside its own page", () => {
    const rows: [string, string, string][] = [["Untitled", "Open,attachments/u/a.png", "Status: Open\nFile: ../attachments/u/a.png"], ["Untitled", "Done,attachments/u/b.png", "Status: Done\nFile: ../attachments/u/b.png"]];
    const r = made("Status,File", rows, { "attachments/u/a.png": png(), "attachments/u/b.png": png() });
    expect(r.tables).toHaveLength(1);
    expect(r.pages.flatMap((p) => p.attachments.map((a) => a.path))).toEqual(["knowledge/notion/db/untitled.assets/a.png", "knowledge/notion/db/untitled-2.assets/b.png"]);
  });

  it("puts what's under a page called Readme in a folder of its own, tables or none", () => {
    const files = { [`README ${A}.md`]: "# README\n", [`README/Setup ${B}.md`]: "# Setup\n" };
    for (const r of [convert(files), convert(files, {}, {}, room)]) expect(r.pages.map((p) => p.path)).toEqual(["knowledge/notion/readme.md", "knowledge/notion/readme/setup.md"]);
  });

  it("stays one where two of a name share a folder, whose rows it would mix", () => {
    const { flat, tables } = convert({ [`Untitled ${A}_all.csv`]: "Name,Status\nOne,Live\n", [`Untitled ${B}_all.csv`]: "Name,Area\nTwo,Web\n", [`Untitled/One ${C}.md`]: "# One\n\nStatus: Live\n", [`Untitled/Two ${D}.md`]: "# Two\n\nArea: Web\n" }, {}, {}, room);
    expect(tables).toEqual([]);
    expect(flat.map((f) => f.why)).toEqual(Array(2).fill("not every row came in now as a page of its own"));
    // One whose rows are in a folder of another name, as a view's can be: its page wouldn't be what that opens with.
    const view = convert({ [`Board ${A}_all.csv`]: "Name,Status\nOne,Live\n", [`Tasks/One ${C}.md`]: "# One\n\nStatus: Live\n" }, {}, {}, room);
    expect(view.flat).toEqual([{ path: "knowledge/notion/board.md", why: "its rows aren't in a folder of their own" }]);
  });

  it("leaves what's too long for a table's cell, or of several lines, in the list, and takes a property with no name", () => {
    const [long, cell] = ["x".repeat(121), "y".repeat(120)];
    const { tables, pages } = convert({ [`DB ${A}_all.csv`]: `Name,Long,Cell,Lines,Property\nRow,${long},${cell},"One\nTwo",Low\n`, [`DB/Row ${B}.md`]: `# Row\n\nLong: ${long}\nCell: ${cell}\nLines: One\nTwo\n: Low\n` }, {}, {}, room);
    expect(tables[0]!.fields.map((f) => f.name)).toEqual(["cell", "property"]);
    expect(byPath(pages)["knowledge/notion/db/row.md"]).toMatchObject({ fields: { cell, property: "Low" }, body: `# Row\n\n- **Long:** ${long}\n- **Lines:** One<br>Two\n` });
  });

  it("is where its page is now for whatever links it: by its address in Notion, and by a relation, by its name", () => {
    const { pages, tables } = convert(
      {
        [`Home ${C}.md`]: `# Home\n\n[Rota](https://www.notion.so/${A})\n`,
        [`Rota, all ${A}.md`]: "# Rota, all\n",
        [`Rota, all ${A}_all.csv`]: "Name,Status\nAna,Live\n",
        [`Rota, all/Ana ${B}.md`]: "# Ana\n\nStatus: Live\n",
        [`Teams ${D}_all.csv`]: `Name,Rota\nOps,"Old, Rota, all (Rota,%20all%20${A}.md)"\n`,
      },
      {},
      {},
      room,
    );
    expect(tables.map((t) => t.path)).toEqual(["knowledge/notion/rota-all"]);
    expect(pageLinks(byPath(pages)["knowledge/notion/home.md"]!.body)).toEqual(["rota-all/index.md"]);
    expect(byPath(pages)["knowledge/notion/teams.md"]!.body).toContain("| Ops | Old, [Rota, all](rota-all/index.md) |");
  });

  it("stays one where a row wasn't picked, or came in before", () => {
    expect(why(db({}, {}, { skip: ["Slow logins"] })).flat).toEqual([expect.stringContaining("not every row")]);
    const before = db({}, { ids: new Set(["slow-logins"]), notion: new Map([[E, "knowledge/ops/slow-logins.md"]]) });
    expect(why(before).flat).toEqual([expect.stringContaining("not every row")]);
    expect(byPath(before.pages)["knowledge/notion/incidents.md"]!.body).toContain("| [Slow logins](../ops/slow-logins.md) | sev3 |");
  });

  it("puts a later import's new row beside the others of a database that's in already", () => {
    const later = db({}, { ids: new Set(["incidents", "queue-stuck"]), paths: new Set(["knowledge/notion/incidents/index.md", "knowledge/notion/incidents/queue-stuck.md"]), notion: new Map([[B, "knowledge/notion/incidents/index.md"], [C, "knowledge/notion/incidents/queue-stuck.md"]]) });
    expect(later.tables).toEqual([]);
    expect(later.flat).toEqual([]);
    expect(later.pages.map((p) => p.path)).toEqual(["knowledge/notion/fix.md", "knowledge/notion/home.md", "knowledge/notion/incidents/slow-logins.md"]);
    expect(byPath(later.pages)["knowledge/notion/incidents/slow-logins.md"]!.body).toContain("- **Severity:** sev3");
  });

  it("makes none unless it's asked to", () => {
    const { tables, flat, pages } = convert(files);
    expect([tables, flat, pages.some((p) => p.fields)]).toEqual([[], [], false]);
    expect(byPath(pages)["knowledge/notion/incidents.md"]!.body).toContain("| Name | Severity |");
  });
});
