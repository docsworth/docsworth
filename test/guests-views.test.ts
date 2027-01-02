import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { COMMENTS_BRANCH, noComments, serializeComments, type StoredComment } from "../src/core/comments.js";
import { FOLLOWED_DIR, type FollowedFile, noMarks, serializeFollowed, textOf } from "../src/core/followed.js";
import { GitHubClient } from "../src/core/github.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { TOOLS } from "../src/core/tool-registry.js";
import { asClone } from "./comment-fixture.js";
import { FakeGitHub } from "./fake-github.js";
import { gitAt } from "./git-fixture.js";
import { acmeOnGitHub, NOW, overHttp, page } from "./helpers.js";
import { png } from "./image-fixtures.js";
import { ENG_PAGE, mirrorPage, serveMirror, writeMirror } from "./mirror-helpers.js";

// What a guest is answered. They've no clone and no GitHub, so nothing may tell them of what they aren't shown: each tool
// they have is called in two repositories that differ only in that, and the answers are compared whole. And what they are
// answered is what someone on GitHub is who is on no team, but for what's listed here.

const GUEST: Identity = { mode: "github", login: null, guest: { id: "0123456789abcdef", name: "Sam Lee" }, teams: new Set(), repoAccess: true, canWrite: false };
const READER: Identity = { mode: "github", login: "carl", userId: 1007, teams: new Set(), repoAccess: true, canWrite: false };
/** A mirrored page of a space that isn't theirs, which an internal page links to. In each world it has another title. */
const theirs = (title: string) => mirrorPage("SEC", "900", title, "Hush.", { acl: "security", owner_team: "security" });
/** What an internal page hides from them: a link, its label, and a path written out. In each world it's another page's. */
const HIDES = (secret: string, title: string, then = "Then tell everyone about the merger.") =>
  `# Move the keys\n\nFollow [${title}](../security/${secret}.md) first. See knowledge/security/${secret}.md too.\n\n${then}\n\n![The plan](plan.png) ![Theirs](../security/plan.png)\n\nIt was [the old wiki's](${ENG_PAGE.url}), and ${theirs(title).url} says who.\n`;

/** What the guest once asked, which is right in one world. */
const THEIRS = "Is knowledge/security/vault-rotation.md the one?";

interface World {
  secret: string;
  title: string;
  /** Who CODEOWNERS has for a page whose owner it doesn't bear out. */
  owners: string;
  /** What the team's pages say, over and over: a word two internal pages are ranked by. */
  word: string;
  pages: number;
  invalid: number;
}
const WORLDS: Record<"one" | "other", World> = {
  one: { secret: "vault-rotation", title: "Vault rotation", owners: "@acme/incident-legal", word: "merger", pages: 12, invalid: 2 },
  other: { secret: "key-swap", title: "Swapping the keys", owners: "@acme/layoffs @sam", word: "lease", pages: 3, invalid: 0 },
};

const cleanups: (() => void | Promise<void>)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
});
const roots = { one: "", other: "" };
/** The commits that changed the page that hides something, its first version's and its last's, and every name git has for a page's text. */
const history: Record<string, { first: string; last: string; blobs: string[] }> = {};

async function build(w: World, policy = "  guests: internal\n"): Promise<string> {
  const { root, cleanup } = acmeOnGitHub();
  cleanups.push(cleanup);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const config = join(root, ".knowledge/config.yaml");
  writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\npolicy:\n${policy}collections:\n  - folder: moves\n    fields:\n      note: { type: text }\n`);
  const keys = (then?: string) => write("knowledge/moves/keys.md", page({ id: "mv-keys", title: "Move the keys", description: `After [${w.title}](../security/${w.secret}.md).`, fields: { note: "Said aloud." } }, HIDES(w.secret, w.title, then)));
  keys("Then say nothing.");
  writeFileSync(join(root, "knowledge/moves/plan.png"), png());
  // An image of theirs beside their pages, there in one world: asking for it is as asking for none.
  if (w.invalid) writeFileSync(join(root, "knowledge/security/plan.png"), png());
  serveMirror(root);
  await writeMirror(root, { ENG: [ENG_PAGE], SEC: [theirs(w.title), ...Array.from({ length: w.pages }, (_, i) => mirrorPage("SEC", `${901 + i}`, `On the ${w.word} ${i}`, `${w.word} `.repeat(30), { acl: "security", owner_team: "security" }))] });
  write("knowledge/moves/a.md", page({ id: "mv-a", title: "First of two" }, "# First of two\n\nThe merger is one thing to say here.\n"));
  // A page that names a file by a path, and in one world a file there, beside the page: which of them it then means goes by that.
  write("knowledge/moves/flow.md", page({ id: "mv-flow", title: "How it goes" }, `# How it goes\n\n${"Filler. ".repeat(40)} \`drawings/flow.sh\`\n`));
  // Whose words outrank it, where it isn't taken to be the page that describes the file asked for.
  write("knowledge/moves/words.md", page({ id: "mv-words", title: "Drawings of the flow, as sh" }, "# Drawings of the flow\n\nDrawings, flow, sh: a flow in drawings, as sh.\n"));
  if (w.invalid) {
    mkdirSync(join(root, "knowledge/moves/drawings"), { recursive: true });
    writeFileSync(join(root, "knowledge/moves/drawings/flow.sh"), "echo\n");
  }
  write("knowledge/moves/b.md", page({ id: "mv-b", title: "Other of two" }, "# Other of two\n\nThe lease is one thing to say here.\n"));
  write("knowledge/moves/unowned.md", page({ id: "mv-unowned", title: "Whose is this" }));
  write(`knowledge/security/${w.secret}.md`, page({ id: w.secret, title: w.title, acl: "security", owner_team: "security" }, "# Secret\n"));
  for (let i = 0; i < w.pages; i++) write(`knowledge/security/more/${w.word}-${i}.md`, page({ id: `${w.word}-${i}`, title: `On the ${w.word} ${i}`, acl: "security", owner_team: "security" }, `# On it\n\n${`${w.word} `.repeat(30)}\n`));
  for (let i = 0; i < w.invalid; i++) write(`knowledge/security/broken-${i}.md`, "---\ntitle: [\n---\n");
  appendFileSync(join(root, "CODEOWNERS"), `\n/knowledge/moves/unowned.md ${w.owners}\n/knowledge/${w.word}/ @acme/only-${w.word}\n`);
  asClone(root, "acme/knowledge");
  const git = gitAt(root);
  const first = git.commit("2026-10-01", "pages", "Priya");
  keys();
  const last = git.commit("2026-10-20", `say it, as ${w.title} does`, "Omar");
  const run = (...args: string[]) => git.git(args).trim();
  const blob = run("rev-parse", "HEAD:knowledge/moves/keys.md");
  history[root] = { first, last, blobs: run("rev-list", "--objects", "--all").split("\n").filter((l) => l.endsWith(".md")).map((l) => l.slice(0, 40)) };
  // What people wrote: on words everyone is shown, on a hidden link's own, of a page that's hidden, and a guest's own.
  const say = (n: number, text: string, over: Partial<StoredComment> = {}): StoredComment => ({ id: `${n}`.repeat(16), by: { login: "sam", id: 3 }, at: `2026-10-2${n}T12:00:00.000Z`, acl: "internal", text, ...over });
  const on = (exact: string, before: string, after: string) => ({ version: blob, exact, before, after });
  const comments = {
    "mv-keys": [
      say(1, "All of it?", { on: on("tell everyone about the merger", "Then ", ".") }),
      say(2, "This one is old.", { on: on(w.title, "Follow ", " first. See") }),
      say(3, `It's in knowledge/security/${w.secret}.md now.`),
      say(4, THEIRS, { by: { name: "Sam Lee", guest: GUEST.guest!.id }, problem: true }),
      ...(w.invalid ? [say(5, "For the team alone.", { acl: "security" })] : []),
    ],
    [w.secret]: [say(6, "Hush.", { acl: "security" })],
  };
  const kept = (id: string, text: string) => {
    write(".git/one-comment", text);
    return `100644 blob ${run("hash-object", "-w", "--no-filters", join(root, ".git/one-comment"))}\t${id}.json\n`;
  };
  const files = Object.entries(comments).map(([id, list]) => kept(id, serializeComments({ ...noComments(id), comments: list })));
  // Who followed the page; in one world someone of the team did later, while the page was the team's.
  const followed = (login: string, id: number, on: string, acl: string): FollowedFile["followed"][number] => ({ by: { login, id }, on, text: textOf(new RepoLoader(root, { now: () => NOW }).current().repo.byId.get("mv-keys")!), acl });
  const marks = kept("mv-keys", serializeFollowed({ ...noMarks("mv-keys"), followed: [...(w.invalid ? [followed("omar", 4, "2026-10-29", "security")] : []), followed("sam", 3, "2026-10-28", "internal")] }));
  const tree = (input: string) => git.git(["mktree"], {}, input).trim();
  const commit = run("-c", "user.name=t", "commit-tree", tree(`040000 tree ${tree(marks)}\t${FOLLOWED_DIR}\n040000 tree ${tree(files.join(""))}\tpages\n`), "-m", "comments");
  run("update-ref", `refs/remotes/origin/${COMMENTS_BRANCH}`, commit);
  return root;
}
beforeAll(async () => {
  roots.one = await build(WORLDS.one);
  roots.other = await build(WORLDS.other);
});

function serviceOf(root: string, who: Identity) {
  const gh = new FakeGitHub("acme/knowledge", "acme", { docsbot: { login: "docsbot", teams: [], push: true } }, root);
  const client = new GitHubClient("docsbot", { fetch: gh.fetch, sleep: async () => {} });
  const loader = new RepoLoader(root, { positions: true, now: () => NOW });
  // It fetches comments in the background, which writes in `.git`: done before the folder goes.
  cleanups.push(() => loader.comments.settled());
  const s = overHttp(new KnowledgeService(root, { get: async () => who, fresh: async () => who, github: client }, () => NOW, loader));
  return { s, gh };
}
type Calls = Record<string, ((s: KnowledgeService, root: string) => Promise<unknown>)[]>;

/** Each tool a guest has, with every argument that could ask for more. */
const CALLS: Calls = {
  ui_capabilities: [(s) => s.uiCapabilities(), (s) => s.uiCapabilities({ with_acl: "security" })],
  ui_overview: [(s) => s.uiOverview({}), (s) => s.uiOverview({ due_all: true, stale_all: true, recent_all: true, drafts_all: true, comments_all: true, changed_all: true, long_all: true })],
  ui_graph: [(s) => s.uiGraph({}), (s) => s.uiGraph({ owner_team: "security" }), (s) => s.uiGraph({ around: "mv-keys" }), (s) => s.uiGraph({ around: "pol-db-creds" })],
  ui_tree: [(s) => s.uiTree({}), (s) => s.uiTree({ path: "moves" }), (s) => s.uiTree({ path: "security" }), (s) => s.uiTree({ with_acl: "security" })],
  ui_pages: [(s) => s.uiPages({}), (s) => s.uiPages({ owner_team: "security" }), (s) => s.uiPages({ path: "security" }), (s) => s.uiPages({ status: "overdue" })],
  ui_folder: [(s) => s.uiFolder({ path: "." }), (s) => s.uiFolder({ path: "moves", all: true }), (s) => s.uiFolder({ path: "security", all: true })],
  ui_filters: [(s) => s.uiFilters({ all: true })],
  ui_titles: [(s) => s.uiTitles({ changes: true }), (s) => s.uiTitles({ ids: ["mv-keys", "merger-0", "lease-0"], changes: true })],
  ui_backlinks: [(s) => s.uiBacklinks({ id: "mv-keys", all: true }), (s) => s.uiBacklinks({ id: "merger-0", all: true })],
  ui_related: [(s) => s.uiRelated({ id: "mv-keys", all: true })],
  ui_links_out: [(s) => s.uiLinksOut({ id: "mv-keys", all: true })],
  ui_history: [
    (s) => s.uiHistory({ id: "mv-keys" }),
    (s, root) => s.uiHistory({ id: "mv-keys", commit: history[root]!.last }),
    (s, root) => s.uiHistory({ id: "mv-keys", from: history[root]!.first, commit: history[root]!.last }),
    (s, root) => s.uiHistory({ id: "mv-keys", at: history[root]!.first }),
    (s, root) => s.uiHistory({ id: "merger-0", at: history[root]!.first }),
  ],
  ui_byline: [(s) => s.uiByline({ id: "mv-keys" })],
  ui_search: [
    (s) => s.uiSearch({ query: "merger lease", include_stale: true }),
    (s) => s.uiSearch({ query: "merger lease" }),
    (s) => s.uiSearch({ query: "vault rotation" }),
    (s) => s.uiSearch({ query: "knowledge/security/vault-rotation.md" }),
    (s) => s.uiSearch({ query: "whose is this" }),
    (s) => s.uiSearch({ query: "whose is this", include_stale: true }),
    (s) => s.uiSearch({ query: "\"to say here\"", include_stale: true }),
    (s) => s.uiSearch({ query: "merge", folder: "security" }),
    (s) => s.uiSearch({ query: "drawings/flow.sh", include_stale: true }),
    (s) => s.uiSearch({ query: "knowledge/moves/drawings/flow.sh", include_stale: true }),
  ],
  ui_page: [(s) => s.uiPage({ id: "mv-keys", all: true }), (s) => s.uiPage({ id: "mv-unowned" }), (s) => s.uiPage({ id: "merger-0" }), (s) => s.uiPage({ id: ENG_PAGE.id }), (s) => s.uiPage({ id: theirs(WORLDS.one.title).id })],
  ui_comments: [(s) => s.uiComments({ id: "mv-keys", all: true })],
  ui_for_you: [(s) => s.uiForYou({ all: true })],
  ui_comment: [(s) => s.uiComment({ id: "merger-0", action: "add", text: "x" }), (s) => s.uiComment({ id: "mv-keys", action: "delete", comment: "0".repeat(16), seen: "x" })],
  ui_attachment: [(s) => s.uiAttachment({ id: "mv-keys", src: "plan.png" }), (s) => s.uiAttachment({ id: "mv-keys", src: "../security/plan.png" }), (s) => s.uiAttachment({ id: "mv-keys", src: "../security/x.png" }), (s) => s.uiAttachment({ id: "mv-keys", src: "x.png", pr_number: 1 })],
};
/** An answer whole, but for the names of commits, which are of all a repository holds. */
const plain = (s: string) => s.replace(/(?<!"version": ")\b[0-9a-f]{40}\b/g, "COMMIT");
const said = (call: Promise<unknown>) => call.then((ok) => JSON.stringify(ok, null, 1), (e: { code?: string; message: string }) => (e.code ? `${e.code}: ${e.message}` : Promise.reject(e)));

/** Where two answers differ, by the names of the fields: in a list, whichever of its rows. */
function apart(a: string, b: string): string[] {
  const walk = (x: unknown, y: unknown, at: string): string[] => {
    if (JSON.stringify(x) === JSON.stringify(y)) return [];
    if (!x || !y || typeof x !== "object" || typeof y !== "object" || Array.isArray(x) !== Array.isArray(y)) return [at];
    if (Array.isArray(x) && x.length !== (y as unknown[]).length) return [`${at}[length]`];
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], Array.isArray(x) ? `${at}[]` : `${at}.${k}`));
  };
  // A search's rows by their page: in which order is told of apart.
  const rows = (v: { results?: { id: string }[] }) => (v.results ? { ...v, order: v.results.map((r) => r.id).join(" "), results: v.results.toSorted((r, s) => (r.id < s.id ? -1 : 1)) } : v);
  const read = (s: string): unknown => (s.startsWith("{") ? rows(JSON.parse(s)) : s);
  return walk(read(a), read(b), "");
}

describe("what a guest is answered", () => {
  it("is asked here of every tool they have", () => {
    expect(Object.keys(CALLS).sort()).toEqual(TOOLS.filter((t) => t.guest).map((t) => t.name).sort());
  });

  it.each(Object.keys(CALLS))("%s says nothing of what they aren't shown: two repositories that differ in it alone answer alike", async (tool) => {
    const [one, other] = [serviceOf(roots.one, GUEST), serviceOf(roots.other, GUEST)];
    for (const [i, call] of CALLS[tool]!.entries()) {
      const [a, b] = [await said(call(one.s, roots.one)), await said(call(other.s, roots.other))];
      expect(plain(a), `call ${i + 1}`).toBe(plain(b));
      // A page's text has a name in git, which would confirm a guess at what's hidden in it.
      for (const blob of history[roots.one]!.blobs) expect(a, `call ${i + 1}`).not.toContain(blob);
      // Nor is a word of it there, whatever the other world says, but where it's theirs.
      if (tool !== "ui_search") expect(a.replace(THEIRS, "")).not.toMatch(/vault.rotation|key-swap|incident-legal|layoffs|only-merger/i);
    }
    expect(one.gh.requests.map((q) => q.path)).toEqual(other.gh.requests.map((q) => q.path));
    one.s.close();
    other.s.close();
  });

  it("is what someone on GitHub with no team is, but for what they may do and what's the repository's", async () => {
    const [guest, reader] = [serviceOf(roots.one, GUEST), serviceOf(roots.one, READER)];
    const differ = new Set<string>();
    for (const [tool, calls] of Object.entries(CALLS)) for (const call of calls) for (const at of apart(await said(call(guest.s, roots.one)), await said(call(reader.s, roots.one)))) differ.add(`${tool}${at}`);
    // Each for a reason in docs/security-model.md ("Guests").
    expect([...differ].sort()).toEqual(
      [
        // Who they are, and what they may do.
        ...["guest", "login", "person", "write_tools[length]", "writes_off"].map((k) => `ui_capabilities.${k}`),
        "ui_comment",
        // Whose a comment is, and which are theirs to close.
        ...["can_delete", "can_edit", "locked", "mine"].map((k) => `ui_comments.threads[].${k}`),
        // A pull request, which nothing is asked of for them.
        "ui_attachment",
        // The files that aren't pages, and whom CODEOWNERS has for a page.
        "ui_capabilities.teams[length]",
        "ui_overview.skipped_files",
        "ui_overview.stale[].detail",
        "ui_page.gate_reason",
        "ui_search.excluded[].reason",
        "ui_search.results[].gate",
        // A version made of what they're shown.
        ...["ui_history.now", "ui_page.version", "ui_titles.pages[].version"],
        // An order no hidden page has a part in.
        "ui_search.order",
      ].sort(),
    );
  });

  it("tells them who they are, and offers a comment and no change to a page", async () => {
    const { s } = serviceOf(roots.one, GUEST);
    const caps = await s.uiCapabilities();
    expect(caps).toMatchObject({ mode: "github", login: null, guest: "Sam Lee", person: "guest-0123456789abcdef", writes: false, write_tools: ["ui_comment"], writes_off: "guests read pages and comment on them: say in a comment what should change", on_teams: [] });
    expect(caps.teams).not.toContain("only-merger");
    // And everyone is told that the repository has guests, before they write what one could read.
    expect(caps).toMatchObject({ takes_guests: true });
    expect(await serviceOf(roots.one, READER).s.uiCapabilities()).toMatchObject({ takes_guests: true });
    expect(await serviceOf(await build(WORLDS.one, "  identity_cache_seconds: 300\n"), READER).s.uiCapabilities()).not.toHaveProperty("takes_guests");
    expect(caps.collections).toHaveLength(1);
    expect((await s.uiOverview({})) as object).not.toHaveProperty("skipped_files");
    expect(await s.uiPage({ id: "mv-unowned" })).toMatchObject({ citable: false, gate_reason: "ownership unresolved" });
  });

  it("is a mirrored page of a space for everyone, and of a team's as if it weren't there", async () => {
    const { s } = serviceOf(roots.one, GUEST);
    expect(await s.uiPage({ id: ENG_PAGE.id })).toMatchObject({ title: ENG_PAGE.title, acl: "internal", citable: false });
    const asked = (id: string) => said(s.uiPage({ id }));
    expect(await asked("mirror:confluence:SEC:900")).toMatch(/^not_found: /);
    expect(await asked("mirror:confluence:SEC:900")).toBe((await asked("mirror:confluence:SEC:666")).replaceAll("666", "900"));
    const { content } = (await s.uiPage({ id: "mv-keys" })) as { content: string };
    expect(content).toContain(`It was [the old wiki's](${ENG_PAGE.url}), and [restricted page] says who.`);
  });

  it("is no image beside a team's page, as if it weren't there", async () => {
    const { s } = serviceOf(roots.one, GUEST);
    const asked = (src: string) => said(s.uiAttachment({ id: "mv-keys", src }));
    expect(existsSync(join(roots.one, "knowledge/security/plan.png"))).toBe(true);
    expect(await asked("../security/plan.png")).toBe((await asked("../security/x.png")).replaceAll("x.png", "plan.png"));
    expect(await asked("../security/plan.png")).toMatch(/^not_found: /);
    expect(await asked("plan.png")).toContain('"mime": "image/png"');
  });

  it("gives a page a version of what they're shown, which changes with that and with nothing else", async () => {
    const { s } = serviceOf(roots.one, GUEST);
    const shown = (await s.uiPage({ id: "mv-keys" })) as { version: string };
    expect(shown.version).toMatch(/^[0-9a-f]{40}$/);
    const repo = new RepoLoader(roots.one, { now: () => NOW }).current().repo;
    expect(shown.version).not.toBe(repo.byId.get("mv-keys")!.blob);
    const titles = await s.uiTitles({ ids: ["mv-keys"], changes: true });
    expect(titles.pages[0]).toMatchObject({ version: shown.version });
    expect(((await s.uiPage({ id: "mv-a" })) as { version: string }).version).not.toBe(shown.version);
  });
});

describe("the comments a guest is given", () => {
  it("are on the words they're shown, and on a hidden link's are on words that are gone, with the commit whose text had them", async () => {
    const { threads, ...rest } = (await serviceOf(roots.one, GUEST).s.uiComments({ id: "mv-keys", all: true })) as unknown as { threads: { text: string | null; on?: object }[] };
    expect(threads.map((t) => [t.text, t.on])).toEqual([
      [THEIRS, undefined],
      [null, undefined], // it names a page they can't see
      ["This one is old.", { gone: true, at: history[roots.one]!.last }],
      ["All of it?", expect.objectContaining({ words: "tell everyone about the merger" })],
    ]);
    // A team's comment isn't there, nor counted, and nor is who followed the page while it was a team's; and what the server looks versions up by isn't sent.
    expect(rest).toMatchObject({ others: 0, followed: { now: { people: 1, last: { by: "sam", on: "2026-10-28" } } } });
    expect(rest).not.toHaveProperty("versions");
  });

  it("leave them able to comment again, whatever page theirs named: seeing it marks nothing as read", async () => {
    for (const root of [roots.one, roots.other]) {
      const { s, gh } = serviceOf(root, GUEST);
      await s.uiComments({ id: "mv-keys", all: true });
      await s.uiForYou({ all: true });
      const { version } = (await s.uiPage({ id: "mv-a" })) as { version: string };
      const words = { version, exact: "one thing to say", before: "The merger is ", after: " here." };
      const done = (await s.uiComment({ id: "mv-a", action: "add", text: `As ${THEIRS} And knowledge/security/broken-0.md, which one world has and isn't a page.`, on: words })) as { comment: string };
      // What's kept names the file's text in git, as anyone's comment does, and never the version they were given.
      const kept = JSON.parse(gh.file("pages/mv-a.json", COMMENTS_BRANCH)!).comments.find((c: { id: string }) => c.id === done.comment);
      const blob = new RepoLoader(root, { now: () => NOW }).current().repo.byId.get("mv-a")!.blob;
      expect(kept.on).toMatchObject({ version: blob, exact: "one thing to say" });
      expect(blob).not.toBe(version);
      await expect(s.uiComment({ id: "mv-a", action: "add", text: "x", on: { ...words, version: blob! } })).rejects.toThrow("the page has changed since you chose those words");
    }
  });
});

describe("what a guest may call", () => {
  const refusal = (e: { code?: string; message: string }) => [e.code, e.message];
  const method = (tool: string) => tool.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  const callAs = async (who: Identity, tool: string, root = roots.one) => {
    const { s, gh } = serviceOf(root, who);
    const r = await (s as unknown as Record<string, (a: object) => Promise<unknown>>)[method(tool)]!({ id: "mv-a", path: "moves", query: "x", type: "guide", title: "T", owner_team: "platform", body: "# x\n", reason: "why", pr_number: 1, src: "x", action: "add", text: "x", ids: [], paths: ["a.md"], from: "moves", to: "b", at: "a".repeat(40), version: "v", source: 0 }).then(() => "answered", refusal);
    expect(gh.violations).toEqual([]);
    return { r, asked: gh.requests.length };
  };

  it.each(TOOLS.filter((t) => !t.local && !t.guest).map((t) => t.name))("isn't %s, refused before GitHub is asked anything", async (tool) => {
    expect(await callAs(GUEST, tool)).toEqual({ r: ["forbidden", `\`${tool}\` isn't for guests, who read pages and comment on them`], asked: 0 });
  });

  it("is nothing where the repository takes none, whatever the admin did", async () => {
    const closed = await build(WORLDS.one, "  identity_cache_seconds: 300\n");
    for (const { name } of TOOLS.filter((t) => t.guest)) expect((await callAs(GUEST, name, closed)).r, name).toEqual(["forbidden", "this repository doesn't take guests (policy.guests in .knowledge/config.yaml)"]);
  });

  it("goes by the policy's other rules too, which name no team to them", async () => {
    const root = await build(WORLDS.one, "  guests: internal\n  tools:\n    comment: { teams: [incident-legal] }\n    search: { teams: [] }\n");
    const why = ["forbidden", "the policy doesn't allow guests this (policy.tools in .knowledge/config.yaml)"];
    expect((await callAs(GUEST, "ui_comment", root)).r).toEqual(why);
    expect((await callAs(GUEST, "ui_search", root)).r).toEqual(why);
    expect((await callAs(GUEST, "ui_tree", root)).r).toBe("answered");
    const off = await build(WORLDS.one, "  guests: internal\n  writes: disabled\n");
    expect((await callAs(GUEST, "ui_comment", off)).r).toEqual(["forbidden", "writes are disabled by policy (policy.writes in .knowledge/config.yaml)"]);
  });
});
