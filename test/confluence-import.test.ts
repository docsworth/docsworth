import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Confluence } from "../src/core/confluence.js";
import { readSpace } from "../src/core/confluence-space.js";
import { pageStatus } from "../src/core/gate.js";
import { confluencePagesIn, type ConfluenceResult, importConfluence, ImportError, type ImportOptions } from "../src/core/import.js";
import { lintRepo } from "../src/core/lint.js";
import { loadRepo } from "../src/core/repo.js";
import { CREDENTIALS, fakeConfluence, type FakePage, type FakeSite, SITE } from "./fake-confluence-cloud.js";
import { DEFAULT_CONFIG, INDEX, NOW } from "./helpers.js";
import { png } from "./image-fixtures.js";
import { repoFixtures } from "./repo-fixture.js";

// `docsworth import confluence:…`: a space, by a fake of Confluence Cloud's API, into a repo on disk.

const { fixture, snapshot, tempDir } = repoFixtures();

/** One import as the command does it, and what it asked Confluence. */
const run = async (site: FakeSite, root: string, opts: Partial<ImportOptions> = {}) => {
  const fake = fakeConfluence(site);
  const options = { now: NOW, ...opts };
  const client = new Confluence(CREDENTIALS, { fetch: fake.fetch, sleep: async () => {} });
  const known = confluencePagesIn(root, options);
  const space = await readSpace(client, site.key ?? "ENG", { only: opts.only, skip: opts.skip }, known);
  try {
    return { r: importConfluence(space, root, options), fake };
  } finally {
    space.dispose();
  }
};
const into = async (nodes: FakePage[], opts: Partial<ImportOptions> = {}, site: Partial<FakeSite> = {}) => {
  const { root, read } = fixture(INDEX);
  const { r, fake } = await run({ nodes, ...site }, root, opts);
  const paths = r.imported.map((p) => p.path.replace("knowledge/confluence/", ""));
  /** A page's Markdown after its title. */
  const body = (path: string) => read(`knowledge/confluence/${path}`).replace(/^---\n[^]*?\n---\n# [^\n]*\n\n?/, "").trimEnd();
  return { root, read, r, fake, paths, body };
};
const left = (r: ConfluenceResult) => Object.fromEntries(r.left.map((l) => [l.from, l.reason]));
const page = (id: string, title: string, more: Partial<FakePage> = {}): FakePage => ({ id, title, body: `<p>About ${title}.</p>`, ...more });
const link = (title: string, space = "") => `<ac:link><ri:page ${space ? `ri:space-key="${space}" ` : ""}ri:content-title="${title}"/></ac:link>`;
const macroAnchor = (name: string) => `<p><ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">${name}</ac:parameter></ac:structured-macro></p>`;
/** The ids whose text was asked for. */
const textsAsked = (fake: ReturnType<typeof fakeConfluence>) => fake.sent.filter((s) => s.url.includes("body-format=storage")).map((s) => s.path.split("/").at(-1));

const WIKI: FakePage[] = [
  page("10", "Eng Home", { body: `<p>${link("Rollback")} and <ac:image><ri:attachment ri:filename="Map 1.png"/></ac:image></p>`, files: [{ id: "att1", title: "Map 1.png" }] }),
  page("20", "Runbooks", { parent: "10", type: "folder" }),
  page("21", "Rollback", { parent: "20", labels: [{ name: "ops" }, { name: "payments" }, { name: "favourite", prefix: "my" }], body: `<h1>Steps</h1><p>See <a href="${SITE}/wiki/spaces/ENG/pages/10/Eng+Home">home</a>.</p>` }),
];

describe("docsworth import confluence:<KEY>", () => {
  it("writes a space's tree as drafts that lint clean, linked to each other, and cited by no agent yet", async () => {
    const { root, read, r } = await into(WIKI);
    expect(r).toMatchObject({ attachments: 1, skipped: [], left: [], linksLeft: [], confluenceLinks: [], macros: [], differs: [], unnamed: 0, notPicked: 0, hints: [], extraFields: ["confluence_id"] });
    expect(read("knowledge/confluence/eng-home/runbooks/rollback.md")).toBe(
      `---\ntitle: Rollback\nid: rollback\ntype: runbook\nstatus: draft\nowner_team: platform\nlast_verified: 2026-11-02\nreview_every: 90d\napplies_to:\n  - ops\n  - payments\nconfluence_id: "21"\n---\n# Rollback\n\n## Steps\n\nSee [home](../../eng-home.md).\n`,
    );
    expect(read("knowledge/confluence/eng-home.md")).toContain("[Rollback](eng-home/runbooks/rollback.md) and ![Map 1](eng-home.assets/map-1.png)");
    expect(readFileSync(join(root, "knowledge/confluence/eng-home.assets/map-1.png")).equals(png())).toBe(true);
    const repo = loadRepo(root);
    expect(lintRepo(repo, NOW).diagnostics.filter((d) => d.path.includes("confluence") || d.severity === "error")).toEqual([]);
    expect(repo.pages.filter((p) => p.path.includes("/confluence/")).map((p) => pageStatus(p, repo, NOW).citable)).toEqual([false, false]);
  });

  it("lists the lines that look like they hold a secret, in text, a table and code, and never the secret", async () => {
    const cells = (...c: string[]) => `<tr>${c.map((x) => `<td><p>${x}</p></td>`).join("")}</tr>`;
    const { read, r } = await into([
      page("1", "Setup", { body: `<p><strong>Password:</strong> Tr0ub4dor*3</p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[{\n  "user": "sa",\n  "password": "winter2019!"\n}]]></ac:plain-text-body></ac:structured-macro>` }),
      page("2", "Logins", { body: `<table><tbody><tr><th><p>System</p></th><th><p>Password</p></th></tr>${cells("Staging", "S3cret!x")}${cells("Live", "in the vault")}</tbody></table><table><tbody>${cells("Old", "User: admin<br/>Password: S3cret!y")}</tbody></table>` }),
      page("3", "Policy", { body: "<p>Password: at least 12 characters.</p>" }),
    ]);
    expect(r.secrets.map(({ path, line, what }) => [path, what, read(path).split("\n")[line - 1]])).toEqual([
      ["knowledge/confluence/setup.md", "a password", "**Password:** Tr0ub4dor\\*3"],
      ["knowledge/confluence/setup.md", "a password", '  "password": "winter2019!"'],
      ["knowledge/confluence/logins.md", "a password", "| Staging | S3cret!x |"],
      ["knowledge/confluence/logins.md", "a password", "| Old | User: admin<br>Password: S3cret!y |"],
    ]);
    expect(JSON.stringify(r)).not.toMatch(/Tr0ub4dor|winter2019|S3cret/);
  });

  it("sends only GETs, and the credentials to the site alone", async () => {
    const { fake } = await into(WIKI);
    expect(new Set(fake.sent.map((s) => s.method))).toEqual(new Set(["GET"]));
    expect(new Set(fake.sent.filter((s) => s.authorization).map((s) => s.host))).toEqual(new Set(["acme.atlassian.net"]));
    expect(fake.sent.some((s) => s.host === "api.media.atlassian.com" && s.authorization === null)).toBe(true);
  });

  it("changes nothing that's there, and a second import asks for no text and writes nothing", async () => {
    const { root } = fixture({ ...INDEX, "knowledge/rollback.md": INDEX["knowledge/index.md"]!.replace("id: index", "id: rollback") });
    const before = snapshot(root);
    const first = await run({ nodes: WIKI }, root);
    expect(first.r.imported.map((p) => p.path)).toContain("knowledge/confluence/eng-home/runbooks/rollback-2.md");
    const after = snapshot(root);
    for (const [path, bytes] of Object.entries(before)) if (path !== ".knowledge/config.yaml") expect(after[path]).toBe(bytes);
    const again = await run({ nodes: [...WIKI, page("30", "New", { parent: "21", body: `<p>${link("Eng Home")}</p>` })] }, root);
    expect(again.r.skipped.map((s) => s.path)).toEqual(first.r.imported.map((p) => p.path).sort());
    expect(again.r.imported.map((p) => p.path)).toEqual(["knowledge/confluence/eng-home/runbooks/rollback-2/new.md"]);
    expect(textsAsked(again.fake)).toEqual(["30"]);
    expect(readFileSync(join(root, "knowledge/confluence/eng-home/runbooks/rollback-2/new.md"), "utf8")).toContain("[Eng Home](../../../eng-home.md)");
    const then = snapshot(root);
    for (const [path, bytes] of Object.entries(after)) expect(then[path]).toBe(bytes);
  });

  it("knows a page again by an id someone took the quotes off", async () => {
    const { root } = fixture({ ...INDEX, "knowledge/old.md": INDEX["knowledge/index.md"]!.replace("id: index", "id: old\nconfluence_id: 21") });
    expect((await run({ nodes: WIKI }, root)).r.skipped).toEqual([{ from: "Eng Home/Runbooks/Rollback", path: "knowledge/old.md" }]);
  });

  it("writes nothing on a dry run, and reports the same", async () => {
    const { root } = fixture(INDEX);
    const before = snapshot(root);
    const dry = await run({ nodes: WIKI }, root, { dryRun: true });
    expect(snapshot(root)).toEqual(before);
    expect({ ...(await run({ nodes: WIKI }, root)).r, dryRun: true }).toEqual(dry.r);
  });

  it("takes --only and --skip by the page tree, and asks for no text it doesn't bring in", async () => {
    const nodes = [page("1", "Home"), page("2", "Team A", { parent: "1" }), page("3", "CI/CD", { parent: "2" }), page("4", "Old", { parent: "3" }), page("5", "CI", { parent: "2" }), page("6", "Team B", { parent: "1", body: `<p>${link("CI/CD")}</p>` })];
    const { r, paths, fake } = await into(nodes, { only: ["Team A/CI/CD", "Team B"], skip: ["Old"] });
    expect(paths).toEqual(["ci-cd.md", "team-b.md"]);
    expect(r.notPicked).toBe(4);
    expect(textsAsked(fake).sort()).toEqual(["3", "6"]);
    await expect(into(nodes, { only: ["Team"] })).rejects.toThrow("--only `Team` names no page or folder of space ENG");
  });

  it("restricts every page with --acl, and takes --team, --into and --review-every", async () => {
    const { root } = fixture(INDEX, { codeowners: "/other/ @acme/platform\n" });
    const { r } = await run({ nodes: WIKI }, root, { acl: "hr", team: "people", reviewEvery: "30d", into: "eng" });
    expect(loadRepo(root).pages.filter((p) => p.path.startsWith("knowledge/eng/")).map((p) => [p.acl, p.owner_team, p.review_every])).toEqual([["hr", "people", "30d"], ["hr", "people", "30d"]]);
    expect(r.hints).toEqual([expect.stringContaining("/knowledge/eng/ @acme/people")]);
  });

  it("reads a space page after page", async () => {
    const nodes = Array.from({ length: 23 }, (_, i) => page(String(100 + i), `Page ${i}`, { files: Array.from({ length: i === 3 ? 7 : 0 }, (_, n) => ({ id: `att${n}`, title: `f${n}.png` })) }));
    const { r, fake } = await into(nodes, {}, { pageSize: 5 });
    expect(r.imported).toHaveLength(23);
    expect(r.left).toHaveLength(7);
    expect(fake.sent.filter((s) => s.path.endsWith("/spaces/3145730/pages"))).toHaveLength(10); // five, and once more at the end
  });

  it("reads more labels than a page's answer holds", async () => {
    const labels = Array.from({ length: 60 }, (_, i) => ({ name: `l${i}` }));
    const { root } = await into([page("1", "A", { labels })]);
    expect(loadRepo(root).pages.find((p) => p.title === "A")!.applies_to).toHaveLength(60);
  });
});

describe("what a Confluence import leaves out, and says", () => {
  it("restricted pages, and everything under them, whose text it never asks for", async () => {
    const { r, paths, fake } = await into([
      page("1", "Home"),
      page("2", "Secret", { parent: "1", state: "VIEW_RESTRICTED" }),
      page("3", "Under", { parent: "2" }),
      page("4", "Deeper", { parent: "3" }),
      page("5", "HR", { parent: "1", type: "folder", state: "VIEW_RESTRICTED" }),
      page("6", "Salaries", { parent: "5" }),
      page("7", "Edit only", { parent: "1", state: "EDIT_RESTRICTED" }),
      page("8", "Board", { parent: "1", type: "whiteboard", state: "VIEW_RESTRICTED" }),
      page("9", "On it", { parent: "8" }),
    ]);
    expect(paths).toEqual(["home.md", "home/edit-only.md"]);
    expect(textsAsked(fake).sort()).toEqual(["1", "7"]);
    expect(left(r)).toEqual({
      "Home/Secret": "it has read restrictions",
      "Home/Secret/Under": "it's under a page with read restrictions (Home/Secret)",
      "Home/Secret/Under/Deeper": "it's under a page with read restrictions (Home/Secret)",
      "Home/HR/Salaries": "it's under a folder with read restrictions (Home/HR)",
      "Home/Board": "a whiteboard, which import doesn't take",
      "Home/Board/On it": "it's under a whiteboard with read restrictions (Home/Board)",
    });
  });

  it("asks the older API where v2 gives no answer, and takes only a whole one", async () => {
    const { r, paths } = await into([
      page("1", "Open", { state: 500 }),
      page("2", "Shut", { state: 500, only: ["security"] }),
      page("3", "Under it", { parent: "2", state: 404 }),
      page("4", "Link", { type: "embed" }),
      page("5", "Under a Smart Link", { parent: "4" }),
    ]);
    expect(paths.sort()).toEqual(["link/under-a-smart-link.md", "open.md"]);
    expect(left(r)).toMatchObject({ Shut: "it has read restrictions", "Shut/Under it": "it's under a page with read restrictions (Shut)" });
  });

  it.each<[string, Partial<FakePage>, Partial<FakeSite>]>([
    ["neither API answers", { state: 500, only: 403 }, {}],
    ["v2 says something it doesn't know", { state: "SOMETHING_NEW" }, {}],
    ["v2 says nothing of a state, and v1 nothing", { only: 500 }, { instead: { "/wiki/api/v2/pages/2/restriction-state": () => new Response("{}") } }],
    ["v1's answer is missing who", { state: 500 }, { instead: { "/wiki/rest/api/content/2/restriction": () => new Response(JSON.stringify({ restrictions: { user: { results: [] } } })) } }],
  ])("a page whose restrictions can't be read, and what's under it: %s", async (_, more, site) => {
    const { r, paths, fake } = await into([page("1", "Home"), page("2", "Unsure", { parent: "1", ...more }), page("3", "Under", { parent: "2" })], {}, site);
    expect(paths).toEqual(["home.md"]);
    expect(textsAsked(fake)).toEqual(["1"]);
    expect(left(r)).toEqual({
      "Home/Unsure": "its restrictions couldn't be read, so it's taken as restricted",
      "Home/Unsure/Under": "the restrictions of a page it's under couldn't be read (Home/Unsure), so it's taken as restricted",
    });
  });

  it("a page restricted only by how many, where the list of whom is empty", async () => {
    const { r } = await into([page("1", "A", { state: 500 })], {}, { instead: { "/wiki/rest/api/content/1/restriction": () => new Response(JSON.stringify({ restrictions: { user: { results: [], size: 2 }, group: { results: [], size: 0 } } })) } });
    expect(left(r)).toEqual({ A: "it has read restrictions" });
  });

  it("a page under something that can't be seen, or that goes round", async () => {
    const { r, paths, fake } = await into([page("1", "Orphan", { parent: "999" }), page("2", "Round", { parent: "3" }), page("3", "And round", { parent: "2" }), page("4", "Odd", { parent: "5" }), page("5", "Slides", { type: "slide" as "page" })]);
    expect(paths).toEqual([]);
    expect(textsAsked(fake)).toEqual([]);
    expect(r.left.filter((l) => l.from !== "Slides").map((l) => l.reason)).toEqual(Array(4).fill("it's under something these credentials can't read, so whether it's restricted can't be told"));
  });

  it("archived pages, live docs, and what isn't a page, by name, with the pages under them kept", async () => {
    const { r, paths } = await into(
      [page("1", "Archive", { status: "archived" }), page("2", "Kept", { parent: "1" }), page("3", "Live", { live: true }), page("4", "Empty", { type: "folder" }), page("5", "Full", { type: "folder" }), page("6", "In it", { parent: "5" }), page("7", "Table", { type: "database" })],
      {},
      { blog: ["We shipped"] },
    );
    expect(paths.sort()).toEqual(["archive/kept.md", "full/in-it.md"]);
    expect(left(r)).toEqual({
      Archive: "archived in Confluence",
      Live: "a live doc, which import doesn't take: turn it into a page in Confluence, then import again",
      Empty: "a folder with no page in it that import takes",
      Table: "a database, which import doesn't take",
      "We shipped": "a blog post, which import doesn't take",
    });
  });

  it("says so where what isn't a page can't be listed", async () => {
    const { r, paths } = await into([page("1", "A")], {}, { instead: { "/wiki/rest/api/search": () => new Response("", { status: 403 }) } });
    expect(paths).toEqual(["a.md"]);
    expect(left(r)).toEqual({ Engineering: "its folders, whiteboards, databases, Smart Links and blog posts couldn't be listed, so none it holds is named here: Confluence answered 403" });
  });

  it("a page restricted, moved or gone while the space was read, and its files", async () => {
    const nodes: FakePage[] = [page("1", "A"), page("2", "Shut since"), page("3", "Moved since"), page("4", "Gone since"), page("5", "Under it", { parent: "2" }), page("6", "HR", { type: "folder", state: "VIEW_RESTRICTED" })];
    nodes.push(page("7", "Falcon"), page("8", "Moved up", { parent: "7" }));
    nodes[0]!.body = `<p>${link("Shut since")} <ac:image><ri:attachment ri:filename="s.png"><ri:page ri:content-title="Shut since"/></ri:attachment></ac:image></p>`;
    nodes[1]!.files = [{ id: "att1", title: "s.png" }];
    nodes[0]!.files = [{ id: "att2", title: "only-there.png" }];
    nodes[3]!.body = '<ac:image><ri:attachment ri:filename="only-there.png"><ri:page ri:content-title="A"/></ri:attachment></ac:image>';
    let texts = 0;
    const late = (url: URL) => {
      // Once the last text has gone out, and not before.
      if (url.searchParams.get("body-format") === "storage" && ++texts === 7) {
        nodes[1]!.state = "VIEW_RESTRICTED";
        nodes[2]!.parent = "6";
        nodes[3]!.status = "archived";
        nodes[6]!.state = "VIEW_RESTRICTED"; // and what was in it, taken out of it first
        delete nodes[7]!.parent;
      }
    };
    const { r, paths, root } = await into(nodes, {}, { late });
    expect(texts).toBe(7);
    expect(paths).toEqual(["a.md"]);
    expect(left(r)).toMatchObject({
      "Shut since": "it has read restrictions, since the import started: import again",
      "Shut since/Under it": "it's under a page with read restrictions (Shut since), since the import started: import again",
      "Moved since": "it's under a folder with read restrictions (HR), since the import started: import again",
      "Gone since": "it's gone or has changed, since the import started: import again",
      "Falcon/Moved up": "it was moved, since the import started: import again",
      "A: only-there.png": "no page that came in shows or links it",
    });
    expect(readdirSync(join(root, "knowledge/confluence"))).toEqual(["a.md"]);
    expect(readFileSync(join(root, "knowledge/confluence/a.md"), "utf8")).toContain("[a page in Confluence](https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=2) *(image not imported)*");
  });

  it("a page whose answer doesn't say what it's under", async () => {
    const { r, paths } = await into([page("1", "A"), page("2", "In", { parent: "3" }), page("3", "F", { type: "folder" })], {}, { instead: { "/wiki/api/v2/folders/3": (url) => new Response(JSON.stringify(url.pathname.endsWith("state") ? { state: "OPEN" } : { id: "3", title: "F", status: "current", spaceId: "3145730" })) } });
    expect(paths).toEqual(["a.md"]);
    expect(left(r)).toMatchObject({ In: "it's under something these credentials can't read, so whether it's restricted can't be told" });
  });

  it("folders in folders without end, each asked for and no more than a hundred", async () => {
    const { r, fake } = await into([page("1", "A", { parent: "1000" }), page("1000", "F", { type: "folder" })], {}, { instead: { "/wiki/api/v2/folders/": (url) => { const id = Number(/\d+$/.exec(url.pathname)![0]); return new Response(JSON.stringify({ id: String(id), title: "F", status: "current", spaceId: "3145730", parentId: String(id + 1), parentType: "folder" })); } } });
    expect(r.imported).toEqual([]);
    expect(fake.sent.filter((s) => s.path.includes("/folders/"))).toHaveLength(100);
  });

  it("a page more than 100 levels down, and puts one past the twelfth in the twelfth's directory", async () => {
    const nodes = Array.from({ length: 104 }, (_, i) => page(String(i + 1), `L${i + 1}`, i ? { parent: String(i) } : {}));
    const { r, paths } = await into(nodes);
    expect(r.imported).toHaveLength(100);
    expect(r.left.map((l) => l.reason)).toEqual(Array(4).fill("it's more than 100 levels down"));
    expect(Math.max(...paths.map((p) => p.split("/").length))).toBe(13);
    expect(paths.find((p) => p.endsWith("/l100.md"))).toBe(`${Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("/")}/l100.md`);
  });

  it("a page that can't be read, or changed meanwhile, and no other for it", async () => {
    const { r, paths } = await into([page("1", "A"), page("2", "Broken"), page("3", "Archived since"), page("4", "Files")], {}, {
      instead: {
        "/wiki/api/v2/pages/4/attachments": () => new Response("", { status: 403 }),
        "/wiki/api/v2/pages/3": (url) => (url.pathname.endsWith("/3") ? new Response(JSON.stringify({ id: "3", status: "archived", body: { storage: { value: "x" } } })) : new Response(JSON.stringify({ state: "OPEN" }))),
        "/wiki/api/v2/pages/2": (url) => (url.pathname.endsWith("/2") ? new Response("", { status: 500 }) : new Response(JSON.stringify({ state: "OPEN" }))),
      },
    });
    expect(paths).toEqual(["a.md"]);
    expect(left(r)).toEqual({ Broken: "it couldn't be read: Confluence answered 500", "Archived since": "it changed in Confluence while it was read: import again", Files: "it couldn't be read: Confluence answered 403" });
  });

  it("a page over 1 MiB, and links to it that would lead nowhere", async () => {
    const { r, paths, body } = await into([page("1", "Big", { body: `<p>${"word ".repeat(230_000)}</p>` }), page("2", "Small", { body: `<p>${link("Big")}</p>` })]);
    expect(paths).toEqual(["small.md"]);
    expect(left(r)).toEqual({ Big: "over 1 MiB as Markdown" });
    expect(body("small.md")).toBe(`[Big](${SITE}/wiki/pages/viewpage.action?pageId=1)`);
  });

  it("a file of a page that's too big to come in", async () => {
    const { r, body } = await into([page("1", "Big", { body: `<p>${"word ".repeat(230_000)}</p>`, files: [{ id: "att1", title: "p.png" }] }), page("2", "Small", { body: `<ac:image><ri:attachment ri:filename="p.png"><ri:page ri:content-title="Big"/></ri:attachment></ac:image>` })]);
    expect(body("small.md")).toBe("*(image not imported)*");
    expect(r.attachments).toBe(0);
  });

  it("files: those it can't take, each why, and those no page shows", async () => {
    const show = (name: string) => `<ac:image><ri:attachment ri:filename="${name}"/></ac:image>`;
    const { r, body, fake } = await into([
      page("1", "A", {
        body: `<p>${["a.png", "big.png", "x.svg", "lie.png", "gone.png", "b.bin", "sheet.xlsx", "named.png"].map(show).join(" ")}</p>`,
        files: [
          { id: "att1", title: "a.png" },
          { id: "att2", title: "big.png", fileSize: 6 * 1024 * 1024 },
          { id: "att3", title: "x.svg", mediaType: "image/svg+xml" },
          { id: "att4", title: "lie.png", bytes: Buffer.from("<svg/>") },
          { id: "att5", title: "b.bin", mediaType: "application/octet-stream" },
          { id: "att6", title: "sheet.xlsx", mediaType: "application/vnd.ms-excel" },
          { id: "att7", title: "named.png", mediaType: "application/octet-stream" },
          { id: "att8", title: "unused.png" },
        ],
      }),
    ]);
    expect(r.attachments).toBe(2);
    expect(body("a.md")).toBe(`![a](a.assets/a.png) *${["big", "x", "lie", "", "b", "sheet"].map((n) => (n ? `(image not imported: ${n})` : "(image not imported)")).join(" ")}* ![named](a.assets/named.png)`);
    expect(left(r)).toEqual({
      "A: big.png": "is over 5 MiB",
      "A: x.svg": "isn't a PNG, JPEG, GIF, WebP or PDF",
      "A: lie.png": "is markup (SVG, HTML or XML), which can carry script: upload a PNG instead",
      "A: b.bin": "isn't a PNG, JPEG, GIF, WebP or PDF",
      "A: sheet.xlsx": "isn't a PNG, JPEG, GIF, WebP or PDF",
      "A: unused.png": "no page that came in shows or links it",
    });
    expect(r.linksLeft).toEqual([{ path: "knowledge/confluence/a.md", link: "gone.png", why: "the page has no such file in Confluence" }]);
    // Only what could be taken was fetched.
    expect(fake.sent.filter((s) => s.path.endsWith("/download")).map((s) => s.path.split("/").at(-2)).sort()).toEqual(["att1", "att4", "att7"]);
  });

  it("a picture of a restricted page, shown on an open one, and takes one of another open page", async () => {
    const from = (title: string) => `<ac:image><ri:attachment ri:filename="p.png"><ri:page ri:content-title="${title}"/></ri:attachment></ac:image>`;
    const { r, body, fake } = await into([
      page("1", "Open", { body: `<p>${from("Secret")} ${from("Other")}</p>` }),
      page("2", "Secret", { state: "VIEW_RESTRICTED", files: [{ id: "att2", title: "p.png" }] }),
      page("3", "Other", { files: [{ id: "att3", title: "p.png" }] }),
    ]);
    expect(body("open.md")).toBe("*(image not imported)* ![p](open.assets/p.png)");
    expect(r.linksLeft).toEqual([{ path: "knowledge/confluence/open.md", link: "p.png", why: "it's a file of a page this import doesn't bring in" }]);
    expect(fake.sent.filter((s) => s.path.includes("att2") || s.path.includes("/pages/2/attachments"))).toEqual([]);
  });
});

describe("links in a Confluence import", () => {
  it("lead to pages that came in, however they're written, and to the heading they name", async () => {
    const at = `${SITE}/wiki`;
    const { r, body } = await into([
      page("3112964", "Target page", { body: `<p>x</p><h2>First: set up!</h2><h2>Roll back</h2><h2>Roll back</h2><p><ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">my spot</ac:parameter></ac:structured-macro></p><h3>Later</h3>` }),
      page("2", "From", {
        body: [
          `<ac:link ac:anchor="Firstsetup!"><ri:page ri:content-title="target  PAGE"/><ac:link-body>a</ac:link-body></ac:link>`,
          `<a href="${at}/spaces/ENG/pages/3112964/Target+page#Roll-back">b</a>`,
          `<a href="/wiki/pages/viewpage.action?pageId=3112964#Targetpage-Rollback">c</a>`,
          `<a href="${at}/x/BIAv">d</a>`,
          `<a href="${at}/display/ENG/Target+page#%3Aplus%3A-my%20spot">e</a>`,
          `<a href="${at}/spaces/ENG/pages/edit-v2/3112964">f</a>`,
          `<ac:link ac:anchor="nowhere"><ri:page ri:content-title="Target page"/><ac:link-body>g</ac:link-body></ac:link>`,
          `<a href="${at}/spaces/ENG/pages/3112964" data-card-appearance="inline">${at}/spaces/ENG/pages/3112964</a>`,
          `<a href="/display/ENG/Target+page">from before addresses had /wiki</a>`,
        ].map((l) => `<p>${l}</p>`).join("") + `<h2>Here</h2><p><ac:link ac:anchor="Here"><ac:link-body>h</ac:link-body></ac:link> <a href="#gone">i</a> <a href="#">j</a></p>`,
      }),
    ]);
    expect(body("from.md").split("\n\n")).toEqual([
      "[a](target-page.md#first-set-up)",
      "[b](target-page.md#roll-back)",
      "[c](target-page.md#roll-back)",
      "[d](target-page.md)",
      "[e](target-page.md#later)",
      "[f](target-page.md)",
      "[g](target-page.md)",
      "[Target page](target-page.md)",
      "[from before addresses had /wiki](target-page.md)",
      "## Here",
      "[h](#here) i j",
    ]);
    expect(r.confluenceLinks).toEqual([]);
    expect(r.linksLeft.map((l) => [l.link, l.why])).toEqual([["knowledge/confluence/target-page.md#nowhere", "the page has no such place, so the link goes to its top"], ["#gone", "the page has no such place: its text stays"]]);
  });

  const byNumber = (id: string) => `${SITE}/wiki/pages/viewpage.action?pageId=${id}`;
  const OPS: Partial<FakeSite> = {
    elsewhere: { "OPS/Deploy guide": "555" },
    far: [page("555", "Deploy guide")],
  };

  it("go to Confluence by number where the page didn't come in, are listed, and name only what's open", async () => {
    const w = `${SITE}/wiki`;
    const said: [string, string][] = [
      [link("Secret"), `[a page in Confluence](${byNumber("2")})`],
      [link("Old"), `[Old](${byNumber("3")})`],
      [link("No such page"), "a page in Confluence"],
      // Of another space, which can be a few people's, and no page of it says so.
      [link("Deploy guide", "OPS"), `[a page in Confluence](${byNumber("555")})`],
      [`<a href="${w}/display/OPS/Deploy+guide">${w}/display/OPS/Deploy+guide</a>`, `[a page in Confluence](${byNumber("555")})`],
      [`<a href="${w}/spaces/OPS/pages/555/Deploy+guide">o</a>`, `[o](${byNumber("555")})`],
      [`<a href="${w}/spaces/OPS/whiteboard/900/Salaries">o</a>`, `[o](${w}/spaces/OPS/whiteboard/900)`],
      [link("Gone", "OPS"), "a page in Confluence"],
      [link("x", "NOSUCH"), "a page in Confluence"],
      [`<ac:link><ri:space ri:space-key="OPS"/></ac:link>`, `[OPS](${w}/spaces/OPS)`],
      [`<a href="${w}/spaces/OPS/overview">o</a>`, `[o](${w}/spaces/OPS)`],
      [`<a href="${SITE}/browse/AB-1">jira</a>`, `[jira](${SITE}/browse/AB-1)`],
      [`<a href="https://x.dev">x</a>`, "[x](https://x.dev)"],
    ];
    const { r, body } = await into([page("1", "A", { body: said.map(([s]) => `<p>${s}</p>`).join("") }), page("2", "Secret", { state: "VIEW_RESTRICTED" }), page("3", "Old", { status: "archived" })], {}, OPS);
    expect(body("a.md").split("\n\n")).toEqual(said.map(([, t]) => t));
    expect(r.confluenceLinks).toEqual([{ path: "knowledge/confluence/a.md", urls: [...["2", "3", "555"].map(byNumber), `${w}/spaces/OPS/whiteboard/900`, `${w}/spaces/OPS`] }]);
    expect(r.linksLeft.map((l) => l.link)).toEqual(["No such page", "Gone", "x"]);
  });

  it("lead to the heading they name on a page that came in before, as it is now", async () => {
    const { root, read } = fixture(INDEX);
    const target = page("1", "Target", { body: "<h2>Roll back</h2><h2>Later</h2>" });
    await run({ nodes: [target] }, root);
    const to = (anchor: string) => `<p><ac:link ac:anchor="${anchor}"><ri:page ri:content-title="Target"/><ac:link-body>${anchor}</ac:link-body></ac:link></p>`;
    const { r } = await run({ nodes: [target, page("2", "From", { body: to("Later") + to("Rollback") + to("Gone") })] }, root);
    expect(read("knowledge/confluence/from.md")).toContain("[Later](target.md#later)\n\n[Rollback](target.md#roll-back)\n\n[Gone](target.md)");
    expect(r.linksLeft.map((l) => l.link)).toEqual(["knowledge/confluence/target.md#Gone"]);
  });

  it("lead to a heading by the text it's written with, a card's title too", async () => {
    const { body } = await into([page("1", "Long name"), page("2", "B", { body: `<h2>See <ac:link><ri:content-entity ri:content-id="1"/></ac:link></h2><h2>Next</h2>${macroAnchor("here")}<p><ac:link ac:anchor="here"><ac:link-body>up</ac:link-body></ac:link> <a href="#See-">see</a></p>` })]);
    expect(body("b.md")).toBe("## See [Long name](long-name.md)\n\n## Next\n\n[up](#next) [see](#see-long-name)");
  });

  it("list a page's own pages that came in now or before, and no other", async () => {
    const { root, read } = fixture(INDEX);
    const list = '<ac:structured-macro ac:name="children"/>';
    const nodes = [page("1", "Home", { body: `${list}<p>and</p>${list}` }), page("2", "Early", { parent: "1", position: 2 }), page("3", "Late", { parent: "1", position: 1 }), page("4", "For HR", { parent: "1" }), page("5", "Shut", { parent: "1", state: "VIEW_RESTRICTED" })];
    await run({ nodes }, root, { only: ["Early"] });
    await run({ nodes }, root, { only: ["For HR"], acl: "hr", into: "hr" });
    const { r } = await run({ nodes }, root);
    expect(read("knowledge/confluence/home.md")).toContain("# Home\n\n- [Late](home/late.md)\n- [Early](early.md)\n\nand\n\n*(the child pages, listed above)*\n");
    expect(r.macros).toEqual([{ name: "children", pages: 1, how: "a list of the child pages that are in the repo" }]);
  });

  it("lead to a page of another space that came in before", async () => {
    const { root } = fixture(INDEX);
    await run({ key: "OPS", nodes: [page("555", "Deploy guide")] }, root, { into: "ops" });
    await run({ nodes: [page("1", "A", { body: `<p>${link("Deploy guide", "OPS")} <a href="${SITE}/wiki/spaces/OPS/pages/555">b</a></p>` })], elsewhere: { "OPS/Deploy guide": "555" } }, root);
    expect(readFileSync(join(root, "knowledge/confluence/a.md"), "utf8")).toContain("[Deploy guide](../ops/deploy-guide.md) [b](../ops/deploy-guide.md)");
  });

  it("never say a restricted page's title, whatever the link to it has in it, nor its file's name", async () => {
    const url = `${SITE}/wiki/spaces/ENG/pages/2/Layoffs+March`;
    const older = `${SITE}/wiki/pages/viewpage.action?spaceKey=ENG&amp;title=Layoffs`;
    const file = '<ri:attachment ri:filename="Layoffs.png"><ri:page ri:content-title="Layoffs"/></ri:attachment>';
    const kept = `${SITE}/wiki/download/attachments/2/Layoffs+March.png?version=1`;
    const said = [`<a href="${older}">${older}</a>`, `<a href="${url}">${url}</a>`, `<a href="${url}">my words</a>`, link("Layoffs"), `<ac:link><ri:content-entity ri:content-id="2"/></ac:link>`, `<ac:structured-macro ac:name="include"><ac:parameter ac:name=""><ac:link><ri:page ri:content-title="Layoffs"/></ac:link></ac:parameter></ac:structured-macro>`, `<ac:image>${file}</ac:image>`, `<ac:link>${file}</ac:link>`, `<ac:link><ri:url ri:value="${url}"/></ac:link>`, `<ac:image><ri:url ri:value="${url}"/></ac:image>`, `<a href="${kept}">${kept}</a>`, `<a href="${kept}">my words</a>`, `<ac:image><ri:url ri:value="${kept}"/></ac:image>`, `<ac:structured-macro ac:name="inc-drawio"><ac:parameter ac:name="diagramName">Layoffs</ac:parameter><ac:parameter ac:name="pageId">2</ac:parameter></ac:structured-macro>`, `<ac:structured-macro ac:name="view-file"><ac:parameter ac:name="name">${file}</ac:parameter></ac:structured-macro>`, `<ac:structured-macro ac:name="children"/>`];
    const nodes = [page("1", "A", { body: said.map((s) => `<p>${s}</p>`).join("") }), page("2", "Layoffs", { parent: "1", state: "VIEW_RESTRICTED", files: [{ id: "att1", title: "Layoffs.png" }] })];
    const { root, r, body } = await into(nodes);
    const to = byNumber("2");
    expect(body("a.md").split("\n\n")).toEqual([`[a page in Confluence](${to})`, `[a page in Confluence](${to})`, `[my words](${to})`, `[a page in Confluence](${to})`, `[a page in Confluence](${to})`, `*(include macro, not imported:* [*a page in Confluence*](${to})*)*`, "*(image not imported)*", "a file (file not imported)", `[a page in Confluence](${to})`, "*(image not imported)*", "a file (file not imported)", "my words (file not imported)", "*(image not imported)*", "*(image not imported)*", "a file (file not imported)"]);
    expect(Object.values(snapshot(join(root, "knowledge"))).join("\n")).not.toContain("Layoffs");
    expect(r.differs).toEqual([]);
    // A page that isn't picked is asked about before it's named.
    const part = await into([...nodes, page("3", "Open one", { body: "x" }), page("4", "B", { body: `<p>${link("Layoffs")} <a href="${SITE}/wiki/spaces/ENG/pages/3">${SITE}/wiki/spaces/ENG/pages/3</a></p>` })], { only: ["B"] });
    expect(part.body("b.md")).toBe(`[a page in Confluence](${to}) [Open one](${byNumber("3")})`);
    // Nor one named only as where a file is from.
    const shown = await into([...nodes, page("4", "B", { body: `<p><ac:image>${file}</ac:image> <ac:link>${file}</ac:link></p>` })], { only: ["B"] });
    expect(shown.body("b.md")).toBe("*(image not imported)* a file (file not imported)");
  });

  it("take a file by its address as by its name", async () => {
    const at = (id: string, name: string) => `${SITE}/wiki/download/attachments/${id}/${name}?version=2&amp;api=v2`;
    const bare = at("2", "s.xlsx");
    const { body } = await into([
      page("1", "A", { body: `<p><img src="/wiki/download/thumbnails/2/Map+1.png?w=9"/> <a href="${at("2", "Map%201.png")}">map</a> <a href="${bare}">sheet</a> <a href="${bare}">${bare}</a> <a href="${at("99", "x.png")}">other</a></p>` }),
      page("2", "B", { files: [{ id: "att1", title: "Map 1.png" }, { id: "att2", title: "s.xlsx", mediaType: "application/vnd.ms-excel" }] }),
    ]);
    expect(body("a.md")).toBe("![](a.assets/map-1.png) [map](a.assets/map-1.png) sheet (file not imported) s.xlsx (file not imported) other (file not imported)");
  });

  it("show another page's file as that page's, where a macro names the page", async () => {
    const file = (name: string, of: string) => `<ac:structured-macro ac:name="view-file"><ac:parameter ac:name="name"><ri:attachment ri:filename="${name}"/></ac:parameter>${of}</ac:structured-macro>`;
    const of = (title: string) => `<ac:parameter ac:name="page"><ac:link><ri:page ri:content-title="${title}"/></ac:link></ac:parameter>`;
    const diagram = (more: string) => `<ac:structured-macro ac:name="inc-drawio"><ac:parameter ac:name="diagramName">plan</ac:parameter>${more}</ac:structured-macro>`;
    const files = (id: string) => [{ id, title: "plan.png" }];
    const { body } = await into([
      page("1", "A", { files: files("att1"), body: `<p>${file("plan.png", "")}</p><p>${file("plan.png", of("B"))}</p><p>${file("only-b.png", of("B"))}</p><p>${diagram('<ac:parameter ac:name="pageId">2</ac:parameter>')}</p><p>${diagram("")}</p>` }),
      page("2", "B", { files: [...files("att2"), { id: "att3", title: "only-b.png" }] }),
    ]);
    // The last says it's another page's, but not which: this one's of that name isn't it.
    expect(body("a.md").split("\n\n")).toEqual(["[plan.png](a.assets/plan.png)", "[plan.png](a.assets/plan-2.png)", "[only-b.png](a.assets/only-b.png)", "![plan](a.assets/plan-2.png)", "*(image not imported)*"]);
  });

  it("know the site by the address it gives, and by the one it was asked at", async () => {
    const other = "https://wiki.acme.example";
    const { body } = await into([page("1", "A", { body: `<p><a href="${other}/wiki/spaces/ENG/pages/2">a</a> <a href="${SITE}/wiki/spaces/ENG/pages/2">b</a></p>` }), page("2", "B")], {}, { web: `${other}/wiki` });
    expect(body("a.md")).toBe("[a](b.md) [b](b.md)");
  });

  // Each address says something of a page that isn't open: its title, or a file's name, in one form or another.
  const DROPPED = "a Confluence address my words";
  const numbered = (to: string, text = "a page in Confluence") => `[${text}](${to}) [my words](${to})`;
  it.each([
    ["at a name the site had before", "https://old-acme.atlassian.net/wiki/spaces/ENG/pages/2000/Layoffs+March", numbered(byNumber("2000"))],
    ["on a host that isn't Atlassian's", "https://wiki.acme.example/wiki/spaces/ENG/pages/2000/Layoffs+March", numbered(byNumber("2000"))],
    ["of a folder", `${SITE}/wiki/spaces/ENG/folder/3000/Layoffs`, numbered(`${SITE}/wiki/spaces/ENG/folder/3000`)],
    ["of a whiteboard", `${SITE}/wiki/spaces/ENG/whiteboard/4000?focus=Layoffs`, numbered(`${SITE}/wiki/spaces/ENG/whiteboard/4000`)],
    ["of a page that isn't found", `${SITE}/wiki/spaces/ENG/pages/999/Layoffs+March`, numbered(byNumber("999"))],
    ["of another Cloud site's page", "https://partner.atlassian.net/wiki/spaces/X/pages/77/Layoffs", numbered("https://partner.atlassian.net/wiki/pages/viewpage.action?pageId=77", "a Confluence address")],
    ["of a file the page doesn't have", `${SITE}/wiki/download/attachments/1/Layoffs+March.xlsx`, "a file (file not imported) my words (file not imported)"],
    ["of a file on a page by its title", "/wiki/download/attachments/embedded-page/ENG/Layoffs%20March/plan.png", DROPPED],
    ["of a sign-in that goes on to it", `${SITE}/wiki/login.action?os_destination=%2Fdisplay%2FENG%2FLayoffs%2BMarch`, DROPPED],
    ["of a sign-in elsewhere", "https://id.atlassian.com/login?continue=https%3A%2F%2Facme.atlassian.net%2Fwiki%2Fdisplay%2FENG%2FLayoffs", DROPPED],
    ["of a mail filter's, around the site's own", "https://nam02.safelinks.example/?url=https%3A%2F%2Facme.atlassian.net%2Fwiki%2Fdisplay%2FENG%2FLayoffs%2BMarch", DROPPED],
    ["of a search", `${SITE}/wiki/search?text=title:Layoffs:x`, DROPPED],
    ["of no form this knows", `${SITE}/wiki/new-form/all-Layoffs-notes`, DROPPED],
    ["of a host with a dot at its end", "https://acme.atlassian.net./wiki/new-form/Layoffs", DROPPED],
    ["of a host in capitals, its slashes the other way", "https://ACME.ATLASSIAN.NET\\wiki\\new-form\\Layoffs", DROPPED],
    ["with a `%` that's no escape in it", `https://x.example/?a=100%&amp;u=https%3A%2F%2Facme.atlassian.net%2Fwiki%2FLayoffs`, DROPPED],
    ["with an escape that isn't UTF-8 against the site's", `https://x.example/?u=%E9https%3A%2F%2Facme.atlassian.net%2Fwiki%2FLayoffs`, DROPPED],
    ["encoded three times", `https://x.example/?u=https%25253A%25252F%25252Facme%25252Eatlassian%25252Enet%25252Fwiki%25252FLayoffs`, DROPPED],
    ["encoded more often than it's read", `https://x.example/?u=${"%25".repeat(1)}${"25".repeat(7)}2Fwiki/Layoffs`, DROPPED],
    ["of a page, from before addresses had `/wiki`", "/pages/viewpage.action?pageId=2000&amp;title=Layoffs", numbered(byNumber("2000"))],
    ["of a page by title, from before then", "/display/HR/Layoffs+Plan", DROPPED],
    ["of the site, with no `/wiki`", `${SITE}/spaces/HR/pages/77/Layoffs`, numbered(byNumber("77"), "a Confluence address")],
    ["of Jira's, that goes on to the wiki", `${SITE}/secure/go?to=/wiki/display/ENG/Layoffs`, DROPPED],
    ["on another host, by a path of Jira's", `https://x.example/browse?u=${SITE}/spaces/HR/pages/77/Layoffs`, DROPPED],
    ["of a mail filter's that writes it its own way", "https://urldefense.example/v2/url?u=https-3A__acme.atlassian.net_wiki_spaces_ENG_pages_2_Layoffs-2BMarch", DROPPED],
    ["of a Cloud site, from when they were at jira.com", "https://acme.jira.com/wiki/display/ENG/Layoffs+March", DROPPED],
    ["of a page there", "https://partner.jira.com/wiki/spaces/X/pages/77/Layoffs", numbered("https://partner.jira.com/wiki/pages/viewpage.action?pageId=77", "a Confluence address")],
    ["of a space, as it was", `${SITE}/wiki/spaces/viewspace.action?key=HR&amp;from=Layoffs`, numbered(`${SITE}/wiki/spaces/HR`, "a Confluence address")],
    ["of a space's home, as it was", `${SITE}/wiki/display/HR?from=Layoffs`, numbered(`${SITE}/wiki/spaces/HR`, "a Confluence address")],
    ["of something else of spaces'", `${SITE}/wiki/spaces/layoffs.action`, DROPPED],
    ["for another program", `ms-word:ofe|u|${SITE}/wiki/download/attachments/2000/Layoffs.docx`, DROPPED],
  ])("copy no address of Confluence's: one %s", async (_, address, text) => {
    const nodes: FakePage[] = [page("1", "A", { body: `<p><a href="${address}">${address}</a> <a href="${address}">my words</a></p><ac:image><ri:url ri:value="${address}"/></ac:image>` }), page("2000", "Layoffs March", { state: "VIEW_RESTRICTED" }), page("3000", "Layoffs", { type: "folder", state: "VIEW_RESTRICTED" }), page("4000", "Layoffs", { type: "whiteboard", state: "VIEW_RESTRICTED" })];
    const { body, r } = await into(nodes);
    expect(body("a.md")).toBe(`${text}\n\n*(image not imported)*`);
    expect(body("a.md")).not.toMatch(/layoffs/i);
    if (text === DROPPED) expect(r.linksLeft.map((l) => l.link)).toEqual([address.replace("&amp;", "&")]);
  });

  it("keep as it is an address that isn't Confluence's, whatever it says", async () => {
    expect((await into([page("1", "A", { body: '<p><a href="https://x.dev/a" data-card-appearance="inline">A title</a></p>' })])).body("a.md")).toBe("<https://x.dev/a>");
    const urls = ["https://github.com/acme/api/pull/2000", "https://x.dev/Layoffs-March", "https://cwiki.apache.org/confluence/display/KAFKA/KIP-500", `${SITE}/jira/software/projects/AB/boards/1`, "https://en.wikipedia.org/wiki/Rollback_(data_management)", "mailto:ada@example.com"];
    const { body, r } = await into([page("1", "A", { body: urls.map((u) => `<p><a href="${u}">x</a></p>`).join("") }), page("2000", "Layoffs March", { state: "VIEW_RESTRICTED" })]);
    expect(body("a.md").split("\n\n")).toEqual(urls.map((u) => `[x](${u.replace("(", "%28").replace(")", "%29")})`));
    expect([r.confluenceLinks, r.linksLeft]).toEqual([[], []]);
  });

  it("keep a link's own words, which whoever opens its page reads, where they're a title too", async () => {
    const { body } = await into([page("1", "A", { body: `<p><a href="${SITE}/wiki/spaces/ENG/pages/2/Old+plan">Old plan</a> <a href="${SITE}/wiki/display/OPS/Rota">Rota</a></p>` }), page("2", "Plan", { state: "VIEW_RESTRICTED" })]);
    expect(body("a.md")).toBe(`[Old plan](${byNumber("2")}) Rota`);
  });

  it("never say a restricted page's title by the name it got, or was made with, while the space was read", async () => {
    const card = `${SITE}/wiki/spaces/ENG/pages/3/Payroll`;
    const nodes: FakePage[] = [page("1", "A", { body: `<p>${link("Layoffs")} ${link("Payroll")} <a href="${card}">${card}</a> ${link("Plan")}</p>` }), page("2", "Plan", { state: "VIEW_RESTRICTED" })];
    const late = (url: URL) => {
      if (url.searchParams.get("body-format") !== "storage") return;
      nodes[1]!.title = "Layoffs";
      nodes[2] = page("3", "Payroll", { state: "VIEW_RESTRICTED" });
    };
    const { root, body } = await into(nodes, {}, { late });
    const to = (id: string) => `[a page in Confluence](${SITE}/wiki/pages/viewpage.action?pageId=${id})`;
    expect(body("a.md")).toBe([to("2"), to("3"), to("3"), to("2")].join(" "));
    expect(Object.values(snapshot(join(root, "knowledge"))).join("\n")).not.toMatch(/Layoffs|Payroll|Plan/);
  });

  it("go to no blog post where a title is more than one's, or another space's", async () => {
    const post = (title: string, space = "") => `<ac:link><ri:blog-post ${space && `ri:space-key="${space}"`} ri:content-title="${title}" ri:posting-day="2026/02/03"/></ac:link>`;
    const { body, r } = await into([page("1", "A", { body: `<p>${post("Weekly")} ${post("Once", "OPS")} ${post("Once")}</p>` })], {}, { blog: ["Weekly", "Weekly", "Once"] });
    expect(body("a.md")).toBe(`a page in Confluence a page in Confluence [Once](${byNumber("772")})`);
    expect(r.linksLeft.map((l) => l.link)).toEqual(["Weekly", "Once"]);
  });

  it("ask for nothing by an id that isn't a number, nor write one", async () => {
    const id = "../../../rest/x?y=Layoffs";
    const { body, fake } = await into([page("1", "A", { body: `<p><ac:link><ri:content-entity ri:content-id="${id}"/></ac:link> <ac:link><ri:content-entity ri:content-id="${id}"/><ac:link-body>b</ac:link-body></ac:link></p><ac:image><ri:attachment ri:filename="a.png"><ri:content-entity ri:content-id="${id}"/></ri:attachment></ac:image><ac:structured-macro ac:name="drawio"><ac:parameter ac:name="diagramName">D</ac:parameter><ac:parameter ac:name="pageId">${id}</ac:parameter></ac:structured-macro>` })]);
    expect(body("a.md")).toBe("*(link, not imported)* b\n\n*(image not imported)(image not imported)*");
    expect(fake.sent.filter((s) => s.url.includes("rest/x") || s.url.includes(".."))).toEqual([]);
  });

  it("go to a current page, where an archived one has its title too", async () => {
    const nodes = [page("1", "A", { body: `<p>${link("Runbook")} <ac:link><ri:attachment ri:filename="r.pdf"><ri:page ri:content-title="Runbook"/></ri:attachment></ac:link></p>` }), page("3", "Runbook", { status: "archived", state: "VIEW_RESTRICTED" }), page("2", "Runbook", { files: [{ id: "att1", title: "r.pdf", mediaType: "application/vnd.ms-excel" }] })];
    expect((await into(nodes)).body("a.md")).toBe("[Runbook](runbook.md) r.pdf (file not imported)");
    // But not where that changed as the space was read.
    const swapped = (url: URL) => {
      if (url.searchParams.get("body-format") === "storage") [nodes[1]!.status, nodes[2]!.status] = ["current", "archived"];
    };
    expect((await into(nodes, {}, { late: swapped })).body("a.md")).toBe(`[a page in Confluence](${byNumber("3")}) a file (file not imported)`);
  });

  it("name what an import of very many pages links too", async () => {
    const many = Array.from({ length: 5001 }, (_, i) => page(String(10_000 + i), `P${i}`, { body: "" }));
    const { body } = await into([page("1", "A", { body: `<p>${link("Old")}</p>` }), page("2", "Old", { status: "archived" }), ...many]);
    expect(body("a.md")).toBe(`[Old](${byNumber("2")})`);
  }, 60_000);

  it("ask for no page by a title longer than one can be", async () => {
    const { fake } = await into([page("1", "A", { body: `<p>${link("x".repeat(256), "OPS")} ${link("y".repeat(255), "OPS")}</p>` })], {}, { elsewhere: { "OPS/x": "555" } });
    expect(fake.sent.filter((s) => s.url.includes("title=")).map((s) => new URL(s.url).searchParams.get("title")![0])).toEqual(["y"]);
  });

  it("ask for no more pages of other spaces than its limit, and stop where none is answered", async () => {
    const many = (n: number) => page("1", "A", { body: `<p>${Array.from({ length: n }, (_, i) => link(`T${i}`, "OPS")).join(" ")}</p>` });
    const site = { elsewhere: { "OPS/x": "555" } };
    const { fake, r } = await into([many(6000)], {}, site);
    expect(fake.sent.filter((s) => s.path === "/wiki/api/v2/pages")).toHaveLength(5000);
    expect(r.imported).toHaveLength(1);
    await expect(into([many(12)], {}, { ...site, instead: { "/wiki/api/v2/pages": (url) => (url.searchParams.has("title") ? new Response("", { status: 503 }) : undefined) } })).rejects.toThrow("Confluence keeps failing");
  });

  it("go to folders, whiteboards and blog posts, and name those that are open", async () => {
    const post = (title: string) => `<ac:link><ri:blog-post ri:content-title="${title}" ri:posting-day="2026/02/03"/></ac:link>`;
    const w = `${SITE}/wiki/spaces/ENG`;
    const bare = (path: string) => `<a href="${w}/${path}">${w}/${path}</a>`;
    const said: [string, string][] = [
      [bare("folder/5000/Open+one"), `[Open one](${w}/folder/5000)`],
      [bare("whiteboard/6000"), `[a page in Confluence](${w}/whiteboard/6000)`],
      [bare("blog/2026/02/03/770/We+shipped"), `[We shipped](${byNumber("770")})`],
      [post("We shipped"), `[We shipped](${byNumber("770")})`],
      [post("We were hacked"), `[a page in Confluence](${byNumber("771")})`],
      [post("Not there"), "a page in Confluence"],
    ];
    const { body } = await into([page("1", "A", { body: said.map(([s]) => `<p>${s}</p>`).join("") }), page("5000", "Open one", { type: "folder" }), page("6000", "In a shut one", { type: "whiteboard", parent: "7000" }), page("7000", "Shut", { type: "folder", state: "VIEW_RESTRICTED" })], {}, { blog: ["We shipped", "We were hacked"], shutBlog: ["We were hacked"] });
    expect(body("a.md").split("\n\n")).toEqual(said.map(([, t]) => t));
  });

  it("name what isn't a page by where it is now, not where the search had it", async () => {
    const found = (ancestors: unknown) => () => new Response(JSON.stringify({ results: [{ content: { id: "6000", type: "whiteboard", title: "Board", ancestors } }] }));
    const at = `${SITE}/wiki/spaces/ENG/whiteboard/6000`;
    const nodes = [page("1", "A", { body: `<p><a href="${at}">${at}</a></p>` }), page("6000", "Board", { type: "whiteboard" })];
    for (const [ancestors, text] of [[[], "Board"], [undefined, "Board"], [[{ title: "Someone's" }], "Board"]] as const) expect((await into(nodes, {}, { instead: { "/wiki/rest/api/search": found(ancestors) } })).body("a.md")).toBe(`[${text}](${at})`);
    // Where it is is asked of what's asked of every page, and not of a search that may be behind.
    const moved = [...nodes.slice(0, 1), page("6000", "Board", { type: "whiteboard", parent: "6001" }), page("6001", "Shut", { type: "folder", state: "VIEW_RESTRICTED" })];
    expect((await into(moved, {}, { instead: { "/wiki/rest/api/search": found([]) } })).body("a.md")).toBe(`[a page in Confluence](${at})`);
    const draft = { "/wiki/api/v2/whiteboards/6000": (url: URL) => new Response(JSON.stringify(url.pathname.endsWith("state") ? { state: "OPEN" } : { id: "6000", title: "Board", status: "draft", spaceId: "3145730", parentId: null })) };
    expect((await into(nodes, {}, { instead: draft })).body("a.md")).toBe(`[a page in Confluence](${at})`);
    // And by the name it has now.
    expect((await into([nodes[0]!, page("6000", "Plan", { type: "whiteboard" })], {}, { instead: { "/wiki/rest/api/search": found([]) } })).body("a.md")).toBe(`[Plan](${at})`);
  });

  it("name nothing that has gone to another space, whatever it's under there", async () => {
    const at = `${SITE}/wiki/spaces/ENG/whiteboard/6000`;
    const post = `<ac:link><ri:blog-post ri:content-title="Once" ri:posting-day="2026/02/03"/></ac:link>`;
    const nodes: FakePage[] = [page("1", "A", { body: `<p><a href="${at}">${at}</a> ${post}</p>` }), page("6000", "Board", { type: "whiteboard" }), page("2", "Under it", { parent: "7000" }), page("7000", "Folder", { type: "folder", space: "555" })];
    const gone: string[] = [];
    const site: Omit<FakeSite, "nodes"> = { blog: ["Once"], goneBlog: gone };
    expect((await into(nodes, {}, site)).body("a.md")).toBe(`[Board](${at}) [Once](${byNumber("770")})`);
    const late = (url: URL) => {
      if (url.searchParams.get("body-format") === "storage") {
        nodes[1]!.space = "555";
        gone.push("Once");
      }
    };
    const { body, r } = await into(nodes, {}, { ...site, late });
    expect(body("a.md")).toBe(`[a page in Confluence](${at}) [a page in Confluence](${byNumber("770")})`);
    // A page under something that isn't the space's is as one under something that can't be seen.
    expect(r.left.map((l) => l.from)).toContain("Under it");
  });

  it("say no title that isn't its author's word, of anything that isn't proved open", async () => {
    const shut = `[a page in Confluence](${byNumber("2000")})`;
    const card = (inner: string) => `<ac:link ac:card-appearance="inline">${inner}</ac:link>`;
    const said: [string, string][] = [
      // A card's text is Confluence's own, and a reader who can't open what it's for isn't shown it.
      [card(`<ri:page ri:content-title="Layoffs March"/><ac:link-body>Layoffs March</ac:link-body>`), shut],
      [card("<ac:link-body>Layoffs March</ac:link-body>"), "a page in Confluence"],
      [card("<ac:link-body>Layoffs of some other space</ac:link-body>"), "a page in Confluence"],
      [`<pre><span>${card(`<ri:page ri:content-title="Layoffs March"/><ac:link-body>Layoffs March</ac:link-body>`)}</span></pre>`, shut],
      [`<pre><a href="${SITE}/wiki/spaces/ENG/pages/2000/Layoffs+March">${SITE}/wiki/spaces/ENG/pages/2000/Layoffs+March</a></pre>`, shut],
      [`<ac:link><ri:page ri:content-title="Layoffs March"/><ac:plain-text-link-body><![CDATA[Layoffs March]]></ac:plain-text-link-body></ac:link>`, shut],
      [link("Layoffs March", "OLDKEY"), "a page in Confluence"],
      [`<ac:link><ri:attachment ri:filename="Names.pdf"><ri:blog-post ri:content-title="We were hacked" ri:posting-day="2026/05/01"/></ri:attachment><ac:link-body>Names.pdf</ac:link-body></ac:link>`, "a file (file not imported)"],
      [`<ac:structured-macro ac:name="contentbylabel"><ac:parameter ac:name="cql">title = "Layoffs March"</ac:parameter></ac:structured-macro>`, "*(contentbylabel macro, not imported)*"],
      // And what's open is said.
      [card(`<ri:page ri:content-title="B"/><ac:link-body>An old name</ac:link-body>`), "[B](b.md)"],
      [card("<ac:link-body>B</ac:link-body>"), "B"],
      [`<a href="${SITE}/browse/HR-7" data-card-appearance="inline">HR-7: Layoffs in March</a>`, `<${SITE}/browse/HR-7>`],
      [`<a href="${SITE}/wiki/spaces/ENG/pages/2000/x" data-card-appearance="inline">Layoffs March</a>`, shut],
      [`<a href="${SITE}/wiki/spaces/ENG/pages/2000/Layoffs%20March">${SITE}/wiki/spaces/ENG/pages/2000/Layoffs+March</a>`, shut],
      [`<ac:link ac:anchor="Layoffs: who"><ri:page ri:space-key="HR"/></ac:link>`, "*(link, not imported)*"],
      [`<ac:structured-macro ac:name="viewpdf"><ac:parameter ac:name="name"><ri:attachment ri:filename="Layoffs.pdf"/></ac:parameter><ac:parameter ac:name="page"><ac:link><ri:page ri:content-title="Layoffs March"/></ac:link></ac:parameter></ac:structured-macro>`, "a file (file not imported)"],
      [`<ac:structured-macro ac:name="inc-drawio"><ac:parameter ac:name="diagramName">Layoffs</ac:parameter></ac:structured-macro>`, "*(image not imported)*"],
      [`<ac:image><ri:attachment ri:filename="Layoffs.png"/></ac:image>`, "*(image not imported)*"],
    ];
    const { root, body, r } = await into([page("1", "A", { body: said.map(([s]) => `<p>${s}</p>`).join("") }), page("2", "B"), page("2000", "Layoffs March", { state: "VIEW_RESTRICTED" })], {}, { blog: ["We were hacked"], shutBlog: ["We were hacked"] });
    expect(body("a.md").split("\n\n")).toEqual(said.map(([, t]) => t));
    expect(Object.values(snapshot(join(root, "knowledge"))).join("\n")).not.toMatch(/Layoffs|Names|hacked/);
    expect(r.differs).toEqual([]);
  });

  it("never write a mail filter's address around the site's own, where that isn't Atlassian's", async () => {
    const around = (to: string) => `https://nam02.safelinks.example/?url=https%3A%2F%2F${to}%2Fwiki%2Fdisplay%2FENG%2FLayoffs`;
    const nodes = [page("1", "A", { body: `<p><a href="${around("wiki.acme.example")}">x</a> <a href="${around("other.example")}">y</a></p>` }), page("2", "Layoffs", { state: "VIEW_RESTRICTED" })];
    expect((await into(nodes, {}, { web: "https://wiki.acme.example/wiki" })).body("a.md")).toBe(`x [y](${around("other.example")})`);
  });

  it("name an open page that didn't come in by the title it has now", async () => {
    const nodes = [page("1", "A", { body: `<p>${link("Was")} <ac:link><ri:space ri:space-key="a b/../c"/></ac:link></p>` }), page("2", "Was")];
    const { body } = await into(nodes, { only: ["A"] }, { late: (url) => void (url.searchParams.get("body-format") === "storage" && (nodes[1]!.title = "Is now")) });
    expect(body("a.md")).toBe(`[Is now](${byNumber("2")}) a Confluence address`);
  });

  it("take --into only as its folder is written, where the disk takes another case for it", async () => {
    const { root, read } = fixture(INDEX);
    await run({ nodes: [page("1", "A")] }, root);
    const again = () => run({ nodes: [page("2", "B")] }, root, { into: "Confluence", tables: false });
    if (existsSync(join(root, "knowledge/CONFLUENCE"))) await expect(again()).rejects.toThrow("--into `Confluence` is `confluence` on this disk: write it so, or CODEOWNERS would name a folder that isn't there");
    else expect((await again()).r.imported.map((p) => p.path)).toEqual(["knowledge/Confluence/b.md"]);
    expect(read(".knowledge/config.yaml")).not.toContain("collections");
  });

  it("find a page of the space by the other key it goes by", async () => {
    const { body } = await into([page("1", "A", { body: `<p>${link("B", "TEAM")} <a href="${SITE}/wiki/display/TEAM/C">c</a></p>` }), page("2", "B"), page("3", "C", { state: "VIEW_RESTRICTED" })], {}, { alias: "TEAM" });
    expect(body("a.md")).toBe(`[B](b.md) [c](${SITE}/wiki/pages/viewpage.action?pageId=3)`);
  });

  it("don't take a blog post's file for the page's own", async () => {
    const { body, r } = await into([page("1", "A", { body: `<ac:image><ri:attachment ri:filename="p.png"><ri:blog-post ri:content-title="X" ri:posting-day="2026/02/03"/></ri:attachment></ac:image>`, files: [{ id: "att1", title: "p.png" }] })]);
    expect(body("a.md")).toBe("*(image not imported)*");
    expect(r.linksLeft.map((l) => l.why)).toEqual(["it's a file of a page this import doesn't bring in"]);
  });

  it("name a page that came in before as the repo does, and not one fewer people can read", async () => {
    const { root, read } = fixture(INDEX);
    await run({ nodes: [page("1", "Plans")] }, root);
    await run({ nodes: [page("2", "Pay")] }, root, { acl: "hr", into: "hr" });
    const card = (id: string) => `<ac:link><ri:content-entity ri:content-id="${id}"/></ac:link>`;
    const address = `${SITE}/wiki/spaces/ENG/pages/2/Pay+cuts`;
    // Both restricted, and given new names, since.
    const now = [page("1", "Layoffs", { state: "VIEW_RESTRICTED" }), page("2", "Pay cuts", { state: "VIEW_RESTRICTED" })];
    await run({ nodes: [...now, page("3", "New", { body: `<p>${card("1")} ${card("2")} ${link("Pay cuts")} <a href="${address}">${address}</a></p>` })] }, root);
    expect(read("knowledge/confluence/new.md")).toContain("[Plans](plans.md) [a page](../hr/pay.md) [a page](../hr/pay.md) [a page](../hr/pay.md)");
    // Nor a heading of one that fewer people can read, nor one's title now where the repo has none.
    writeFileSync(join(root, "knowledge/hr/pay.md"), `${read("knowledge/hr/pay.md")}\n## Who leaves\n`);
    writeFileSync(join(root, "knowledge/confluence/plans.md"), read("knowledge/confluence/plans.md").replace("title: Plans", 'title: ""'));
    const { r } = await run({ nodes: [...now, page("5", "Newer", { body: `<p><ac:link ac:anchor="Wholeaves"><ri:content-entity ri:content-id="2"/><ac:link-body>see</ac:link-body></ac:link> ${link("Layoffs")}</p>` })] }, root);
    expect(read("knowledge/confluence/newer.md")).toContain("[see](../hr/pay.md) [a page](plans.md)");
    expect(r.linksLeft).toEqual([{ path: "knowledge/confluence/newer.md", link: "knowledge/hr/pay.md#Wholeaves", why: "fewer people can read that page, so none of its headings is named: the link goes to its top" }]);
    await run({ nodes: [...now, page("4", "For HR", { body: `<p>${card("2")}</p>` })] }, root, { acl: "hr", into: "hr" });
    expect(read("knowledge/hr/for-hr.md")).toContain("[Pay](pay.md)");
  });

  it("hold half a character, in a page or a title, as a mark for one", async () => {
    const { body, paths } = await into([page("1", "A", { body: `<p>${link("x\ud83d", "OPS")} y\udc00</p>` }), page("2", "B \ud83d")], {}, { elsewhere: { "OPS/other": "555" } });
    expect(body("a.md")).toBe("a page in Confluence y\ufffd");
    expect(paths.sort()).toEqual(["a.md", "b.md"]);
  });

  it("keep their text alone where they're no address a page can link", async () => {
    const { r, body } = await into([page("1", "A", { body: `<p><a href="javascript:alert(1)">run</a> <a href="http://[">bad</a> <a href="mailto:ada@example.com">mail</a></p>` })]);
    expect(body("a.md")).toBe("run bad [mail](mailto:ada@example.com)");
    expect(r.linksLeft.map((l) => l.link)).toEqual(["javascript:alert(1)", "http://["]);
  });
});

describe("people, macros and the rest of the report", () => {
  it("names the people Confluence names, a hundred at a time, and counts the others", async () => {
    const at = (id: string) => `<ac:link><ri:user ri:userkey="${id}"/></ac:link>`;
    const users = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`5570:${i}`, `Person ${i}`]));
    const { r, body, fake } = await into([page("1", "A", { body: `<p>${Object.keys(users).map(at).join(" ")} ${at("ff80gone")}</p>` })], {}, { users });
    expect(body("a.md")).toMatch(/^@Person 0 @Person 1 .* @Person 119 @someone$/);
    expect(r.unnamed).toBe(1);
    expect(fake.sent.filter((s) => s.path.endsWith("/user/bulk"))).toHaveLength(2);
  });

  it("counts each macro that came over as something else", async () => {
    const m = (name: string) => `<ac:structured-macro ac:name="${name}"/>`;
    const { r } = await into([page("1", "A", { body: m("toc") + m("gallery") + m("gallery") }), page("2", "B", { body: m("toc") })]);
    expect(r.macros).toEqual([
      { name: "toc", pages: 2, how: "left out: the page view lists a page's headings itself" },
      { name: "gallery", pages: 1, how: "the page says it isn't imported" },
    ]);
  });
});

describe("docsworth import confluence:<KEY> refuses, with nothing written", () => {
  const refuses = async (site: FakeSite, opts: Partial<ImportOptions>, message: string | RegExp, repo: Parameters<typeof fixture>[1] = {}) => {
    const { root } = fixture(INDEX, repo);
    const before = snapshot(root);
    const err = await run(site, root, opts).then(() => undefined, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(ImportError);
    expect(err!.message).toMatch(message);
    expect(snapshot(root)).toEqual(before);
  };

  it("a space the credentials can't see", () => refuses({ key: "ENG", nodes: [], instead: { "/wiki/api/v2/spaces": () => new Response(JSON.stringify({ results: [] })) } }, {}, /^no space `ENG` that these credentials can see.*expired sees no space either$/));
  it("a Confluence that stops answering, where half a space would be worse than none", async () => {
    const nodes = Array.from({ length: 12 }, (_, i) => page(String(i + 1), `P${i}`));
    const instead = (from: string, status: number) => ({ [from]: (url: URL) => (/\/pages\/\d+$/.test(url.pathname) || from.includes("rest") ? new Response("", { status }) : new Response(JSON.stringify({ state: "OPEN" }))) });
    await refuses({ nodes, instead: instead("/wiki/api/v2/pages/", 503) }, {}, /^Confluence keeps failing \(it answered 503\): nothing was imported\. Try again later$/);
    await refuses({ nodes: nodes.map((n) => ({ ...n, state: 500, only: 502 })) }, {}, /^Confluence keeps failing \(it answered 502\)/);
  });
  it("no space for six folders that never answer, asked for twice each", async () => {
    const nodes = [page("1", "A"), ...Array.from({ length: 6 }, (_, i) => [page(String(i + 2), `P${i}`, { parent: String(100 + i) }), page(String(100 + i), `F${i}`, { type: "folder" })]).flat()];
    const { paths } = await into(nodes, {}, { instead: { "/wiki/api/v2/folders/": () => new Response("", { status: 503 }) } });
    expect(paths).toEqual(["a.md"]);
  });
  it("a tree whose folders stop answering", () => refuses({ nodes: Array.from({ length: 12 }, (_, i) => [page(String(i + 1), `P${i}`, { parent: String(100 + i) }), page(String(100 + i), `F${i}`, { type: "folder" })]).flat(), instead: { "/wiki/api/v2/folders/": () => new Response("", { status: 503 }) } }, {}, /^Confluence keeps failing \(it answered 503\)/));
  it("a gateway that doesn't say where its site is", async () => {
    const fake = fakeConfluence({ nodes: [], web: "" }, "https://api.atlassian.com");
    const client = new Confluence({ ...CREDENTIALS, baseUrl: "https://api.atlassian.com/ex/confluence/1" }, { fetch: (u, i) => fake.fetch(u.replace("/ex/confluence/1", ""), i) });
    await expect(readSpace(client, "ENG", {}, new Set())).rejects.toThrow("Confluence didn't say what its site's address is");
  });
  it("a page tree that can't be read", () => refuses({ nodes: [], instead: { "/wiki/api/v2/spaces/3145730/pages": () => new Response("", { status: 403 }) } }, {}, /^Confluence answered 403 \(\/wiki\/api\/v2\/spaces\/3145730\/pages\): nothing was imported$/));
  it("ids that aren't numbers, which go in requests", () => refuses({ nodes: [page("1/../../admin", "A")] }, {}, /answered in a shape import doesn't know: 0\.id/));
  it("credentials refused halfway", () => refuses({ nodes: [page("1", "A")], instead: { "/wiki/api/v2/pages/1": () => new Response("", { status: 401 }) } }, {}, /^Confluence refused the credentials \(401\)/));
  it("pages no team owns", () => refuses({ nodes: [page("1", "A")] }, {}, /no owning team/, { codeowners: "/other/ @acme/platform\n" }));

  it("options that aren't valid, before Confluence is asked anything", () => {
    const { root } = fixture(INDEX);
    for (const [opts, message] of [[{ into: "../out" }, "--into"], [{ team: "@a/b" }, "--team"], [{ acl: "A B" }, "--acl"], [{ reviewEvery: "soon" }, "--review-every"]] as const) expect(() => confluencePagesIn(root, { now: NOW, ...opts })).toThrow(message);
  });

  it("a file in its way that came since, and takes back the rest", async () => {
    const { root } = fixture({ ...INDEX, "knowledge/confluence/a.assets/a.png": "mine" });
    const before = snapshot(root);
    await expect(run({ nodes: [page("1", "A", { body: `<ac:image><ri:attachment ri:filename="a.png"/></ac:image>`, files: [{ id: "att1", title: "a.png" }] })] }, root)).rejects.toThrow("knowledge/confluence/a.assets/a.png is there already");
    expect(snapshot(root)).toEqual(before);
  });
});

describe("the files it fetches meanwhile", () => {
  it("are each their own, where Confluence lists one on two pages", async () => {
    const files = [{ id: "att1", title: "a.png" }];
    const { r } = await into([page("1", "A", { body: `<ac:image><ri:attachment ri:filename="a.png"/></ac:image>`, files }), page("2", "B", { body: `<ac:image><ri:attachment ri:filename="a.png"/></ac:image>`, files })]);
    expect(r.attachments).toBe(2);
  });

  it("are gone when it ends, and when it stops halfway", async () => {
    const tmp = tempDir();
    const was = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const fake = fakeConfluence({ nodes: WIKI });
      const space = await readSpace(new Confluence(CREDENTIALS, { fetch: fake.fetch }), "ENG", {}, new Set());
      const [dir] = readdirSync(tmp);
      expect(readdirSync(join(tmp, dir!))).toHaveLength(1);
      space.dispose();
      expect(readdirSync(tmp)).toEqual([]);
      const two = [{ id: "att1", title: "a.png" }, { id: "att2", title: "b.png" }];
      const stops = fakeConfluence({ nodes: [page("1", "A", { body: `<p><ac:image><ri:attachment ri:filename="a.png"/></ac:image><ac:image><ri:attachment ri:filename="b.png"/></ac:image></p>`, files: two })], instead: { "/wiki/rest/api/content/1/child/attachment/att2": async () => (await new Promise((r) => setTimeout(r, 50)), new Response("", { status: 401 })) } });
      await expect(readSpace(new Confluence(CREDENTIALS, { fetch: stops.fetch }), "ENG", {}, new Set())).rejects.toThrow("refused the credentials");
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      if (was === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = was;
    }
  });
});

describe("docsworth import confluence:<KEY>, the command", () => {
  /** The real command, and a real server on loopback that answers as the fake does. */
  const cli = async (site: FakeSite, args: string[], env: Record<string, string> = {}) => {
    const server = createServer((req, res) => {
      const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      void fake.fetch(new URL(req.url!, req.headers.host === at.slice(7) ? at : undefined).href, { method: req.method, headers: req.headers as Record<string, string> }).then(async (r) => {
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const fake = fakeConfluence(site, origin);
    try {
      const child = spawn(process.execPath, ["--import", "tsx", "--conditions=docsworth-source", "src/cli.ts", "--as-of", "2026-11-02", "import", ...args], { env: { ...process.env, CONFLUENCE_BASE_URL: origin, CONFLUENCE_EMAIL: CREDENTIALS.email, CONFLUENCE_API_TOKEN: CREDENTIALS.token, ...env } });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const code = await new Promise((r) => child.on("close", r));
      for (const secret of [CREDENTIALS.token, CREDENTIALS.email]) expect(out + err).not.toContain(secret);
      return { out, err, code, fake };
    } finally {
      server.close();
    }
  };
  const SITE_OF: FakeSite = { nodes: [page("1", "Home", { body: `<p>\u001b[31mred</p><p>Password: Tr0ub4dor</p><ac:structured-macro ac:name="gallery"/>`, files: [{ id: "att1", title: "x\u001b[2J.zip" }] }), page("2", "Pay \u001b[2J", { parent: "1", state: "VIEW_RESTRICTED" })] };

  it("imports from the command line, and says who can read the pages and what it left", { timeout: 120_000 }, async () => {
    const { root } = fixture(INDEX, { config: DEFAULT_CONFIG });
    const dry = await cli(SITE_OF, ["confluence:ENG", root, "--dry-run", "--json"]);
    const r = JSON.parse(dry.out) as ConfluenceResult;
    expect([r.dryRun, r.imported.length, r.left.length, dry.code]).toEqual([true, 1, 2, 0]);
    expect(dry.err).toContain("docsworth: 2 pages in Engineering (ENG), 2 to look at");
    expect(dry.err).toContain("docsworth: Everyone who can read the knowledge repo can read these pages");
    expect(existsSync(join(root, "knowledge/confluence"))).toBe(false);
    const { out, err, code } = await cli(SITE_OF, ["confluence:eng", root]);
    expect(out).toContain("left       Home/Pay [2J: it has read restrictions");
    expect(out).toContain("left       Home: x\\x1b[2J.zip: no page that came in shows or links it");
    expect(out).toContain("macro      gallery, on 1 page: the page says it isn't imported");
    expect(out).toMatch(/^secret\?    knowledge\/confluence\/home\.md:\d+ looks like it holds a password$/m);
    expect(out).toContain("1 page looks like it holds a password or a key (`secret?` above)");
    expect(out + err + dry.out).not.toContain("Tr0ub4dor");
    expect(out).toContain("Imported 1 page and 0 files (0 in already, 2 left); 0 links left, 0 pages still linking to Confluence.");
    expect(err).toContain("docsworth: Everyone who can read the knowledge repo can read these pages, whoever could read the space in Confluence. Pages with read restrictions were left out.");
    expect(out + err).not.toContain("\u001b");
    expect(code).toBe(0);
  });

  it("says who can read the pages whatever --acl is", { timeout: 120_000 }, async () => {
    const { root } = fixture(INDEX);
    expect((await cli(SITE_OF, ["confluence:ENG", root, "--dry-run", "--acl", "internal"])).err).toContain("docsworth: Everyone who can read the knowledge repo can read these pages");
    expect((await cli(SITE_OF, ["confluence:ENG", root, "--dry-run", "--acl", "hr"])).err).toContain("docsworth: Docsworth shows these pages to team `hr` alone, and everyone who can read the repository's files can read them there, whoever could read the space in Confluence.");
    // A team server's guests read internal pages too, and never a team's.
    const guests = fixture(INDEX, { config: `${DEFAULT_CONFIG}policy:\n  guests: internal\n` }).root;
    expect((await cli(SITE_OF, ["confluence:ENG", guests, "--dry-run"])).err).toContain("docsworth: Everyone who can read the knowledge repo, and every guest of its team server, can read these pages, whoever could read");
    expect((await cli(SITE_OF, ["confluence:ENG", guests, "--dry-run", "--acl", "hr"])).err).not.toContain("guest");
  });

  it("refuses what names no space, and missing credentials, before it asks anything", { timeout: 120_000 }, async () => {
    const { root } = fixture(INDEX);
    const bad = await cli(SITE_OF, ["confluence:EN G", root]);
    expect([bad.code, bad.fake.sent]).toEqual([2, []]);
    expect(bad.err).toContain("`confluence:EN G` names no space: give its key, the part after /spaces/ in a page's address, as `confluence:ENG`");
    const url = await cli(SITE_OF, ["https://acme.atlassian.net/wiki/spaces/ENG", root]);
    expect(url.err).toContain("is an address: for a Confluence space give its key, as `confluence:ENG`");
    const none = await cli(SITE_OF, ["confluence:ENG", root], { CONFLUENCE_API_TOKEN: "" });
    expect([none.code, none.fake.sent]).toEqual([2, []]);
    expect(none.err).toContain("set CONFLUENCE_API_TOKEN to read from Confluence");
  });

  it("still reads a folder of that name as a Notion export", { timeout: 120_000 }, async () => {
    const { root } = fixture(INDEX);
    const odd = fixture({ "confluence:ENG/Page.md": "# Page\n" });
    const r = await cli(SITE_OF, [join(odd.root, "confluence:ENG"), root]);
    expect(r.out).toContain("page       knowledge/notion/page.md: Page");
    expect(r.fake.sent).toEqual([]);
    rmSync(join(odd.root, "confluence:ENG"), { recursive: true });
  });
});
