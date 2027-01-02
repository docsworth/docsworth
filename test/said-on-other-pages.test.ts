import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog } from "../src/core/audit-log.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { SAID_NOTES, SAID_OTHERS_NOTE } from "../src/core/mcp/text.js";
import { LIMITS, PageWords } from "../src/core/said-elsewhere.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, overHttp, page } from "./helpers.js";
import { png } from "./image-fixtures.js";

// A value changed on one page and still said on another: `propose_edit` names the others, so that two pages
// agents may cite don't come to disagree. It never stops the change, and never tells of a page the caller,
// the session or the pull request's readers haven't been shown.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const LIMIT = "Each merchant may send 100 requests per second, with a burst of 200. Over that the API answers `429`.";
const RAISE = { id: "rb-limits", edits: [{ old: "send 100 requests", new: "send 250 requests" }], reason: "Raised on Monday." };
const LINE = "- Limit: 100 requests per second per merchant, with a burst of 200.";
/** The line as it's shown, with no Markdown. */
const SHOWN = LINE.replace("- ", "");
const GATEWAY = { id: "rb-gateway", title: "Gateway", citable: true, snippet: SHOWN };
/** The PR's words before its pages. */
const STILL = "**The old value is still on other pages, as they are now:** ";

/** `root`'s pages: one that gives the limit, and one that repeats it. */
function limits(root: string) {
  const put = (path: string, text: string) => writeFileSync(join(root, path), text);
  const add = (id: string, body: string, meta: Record<string, string> = {}, dir = "runbooks") => put(`knowledge/${dir}/${id}.md`, page({ id, type: "runbook", title: id, ...meta }, body));
  add("rb-limits", `${LIMIT}\n`);
  add("rb-gateway", `# Gateway\n\nIt runs in two regions.\n\n${LINE}\n`, { title: "Gateway" });
  return { put, add };
}


const named = (r: object) => ("also_said_in" in r ? (r.also_said_in as { id: string }[]).map((p) => p.id) : []);

describe("propose_edit on GitHub", () => {
  let acme: ReturnType<typeof acmeOnGitHub>;
  let gh: FakeGitHub;
  let add: ReturnType<typeof limits>["add"];
  beforeEach(() => {
    acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    ({ add } = limits(acme.root));
    gh = new FakeGitHub(
      "acme/knowledge",
      "acme",
      { alice: { login: "alice", teams: ["platform"], push: true }, sam: { login: "sam", teams: ["platform", "security"], push: true } },
      acme.root,
    );
  });
  afterEach(() => expect(gh.violations).toEqual([]));

  const service = (token = "alice", loader?: RepoLoader) => {
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW, loader);
    cleanups.push(() => s.close());
    return s;
  };
  const body = (n?: number) => gh.pulls.find((p) => p.number === n)!.body!;

  it("names the page that still says the old value, by its line, and says what to do", async () => {
    const r = await service().proposeEdit(RAISE);
    expect(r).toMatchObject({ pr_number: expect.any(Number), also_said_in: [GATEWAY], note: SAID_NOTES.github });
    expect(r).not.toHaveProperty("also_said_in_others");
  });

  it("tells the pull request's readers, with the value and the page as code", async () => {
    const r = await service().proposeEdit(RAISE);
    expect(body(r.pr_number)).toContain(
      `**Reason given:**\n\nRaised on Monday.\n\n${STILL}\`100\` on \`rb-gateway\` (\`knowledge/runbooks/rb-gateway.md\`). Where it's the same thing, change it there too.\n\n_Opened by Docsworth`,
    );
  });

  it("says nothing where no page says it: the answer and the pull request are what they were", async () => {
    rmSync(join(acme.root, "knowledge/runbooks/rb-gateway.md"));
    const r = await service().proposeEdit(RAISE);
    expect(Object.keys(r)).toEqual(["pr_url", "pr_number", "branch"]);
    expect(body(r.pr_number)).toContain("Raised on Monday.\n\n_Opened by Docsworth");
  });

  it("goes by the page's text alone, whichever way it's changed", async () => {
    const whole = `${LIMIT.replace("100", "250")}\n`;
    const file = readFileSync(join(acme.root, "knowledge/runbooks/rb-limits.md"), "utf8");
    for (const change of [{ body: whole }, { content: file.replace(LIMIT, whole.trim()) }]) expect(named(await service().proposeEdit({ id: "rb-limits", ...change, reason: "r" }))).toEqual(["rb-gateway"]);
    // A field's value is no text of the page.
    add("rb-gateway", "Review every page here every 90 days, and every key.");
    expect(await service().proposeEdit({ id: "rb-limits", frontmatter: { review_every: "30d" }, reason: "r" })).not.toHaveProperty("note");
    expect(named(await service().proposeEdit({ id: "rb-limits", append: "Review every limit each 90 days.", reason: "r" }))).toEqual([]);
  });

  it("answers for a change with a file attached, for one that moves the page, and for one added to an open pull request, whose text it leaves alone", async () => {
    const drawn = { edits: [{ old: "send 100 requests per second,", new: "send 250 requests per second ![as a graph](rb-limits.assets/limit.png)," }], attachments: [{ name: "limit.png", data: png().toString("base64") }] };
    expect(await service().proposeEdit({ ...RAISE, ...drawn })).toMatchObject({ attached: ["limit.png"], also_said_in: [GATEWAY], note: SAID_NOTES.github });

    const moved = await service().proposeEdit({ ...RAISE, move_to: "runbooks/api-limits.md" });
    expect(moved).toMatchObject({ moved: { to: "knowledge/runbooks/api-limits.md" }, also_said_in: [GATEWAY], note: SAID_NOTES.github });
    expect(body(moved.pr_number)).toContain(`${STILL}\`100\` on \`rb-gateway\``);

    const s = service();
    const first = await s.proposeEdit({ id: "rb-limits", append: "Ask before you raise it.", reason: "r" });
    expect(named(first)).toEqual([]);
    const before = body(first.pr_number);
    expect(await s.proposeEdit({ ...RAISE, pr_number: first.pr_number })).toMatchObject({ updated: true, also_said_in: [GATEWAY], note: SAID_NOTES.github });
    expect(body(first.pr_number)).toBe(before);
  });

  it("passes over a draft, a retired page and a decision, which no one is answered from or which says what was so then", async () => {
    for (const [status, type] of [["draft", "runbook"], ["deprecated", "runbook"], ["canonical", "adr"]] as const) {
      add("rb-gateway", LINE, { status, type });
      expect(await service().proposeEdit(RAISE)).not.toHaveProperty("note");
    }
    add("rb-gateway", LINE, { status: "canonical" });
    expect(named(await service().proposeEdit(RAISE))).toEqual(["rb-gateway"]);
  });

  it("names one past its review date: its owners would verify it as it is. And says it isn't citable, so how to read it", async () => {
    add("rb-gateway", LINE, { title: "Gateway", last_verified: "2025-01-10" });
    const s = service();
    const r = await s.proposeEdit(RAISE);
    expect(r).toMatchObject({ also_said_in: [{ ...GATEWAY, citable: false }] });
    expect(r.note).toContain("`read` each (with `include_stale` where `citable` is false).");
    expect(await s.read({ id: "rb-gateway" })).not.toHaveProperty("content");
    expect(await s.read({ id: "rb-gateway", include_stale: true })).toMatchObject({ content: expect.stringContaining(SHOWN) });
  });

  it("names the first page again as the second is changed, nothing being merged yet, and says that one is done", async () => {
    const s = service();
    expect(named(await s.proposeEdit(RAISE))).toEqual(["rb-gateway"]);
    const back = await s.proposeEdit({ id: "rb-gateway", edits: [{ old: "Limit: 100", new: "Limit: 250" }], reason: "r" });
    expect(named(back)).toEqual(["rb-limits"]);
    expect(back.note).toContain("One that a pull request of yours already changes is done: it's listed until that's merged.");
  });

  it("names five at most, and counts the rest", async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) add(`rb-region-${n}`, LINE);
    const r = await service().proposeEdit(RAISE);
    expect(named(r)).toHaveLength(5);
    expect(r).toMatchObject({ also_said_in_others: 2, note: `${SAID_NOTES.github} ${SAID_OTHERS_NOTE}` });
    expect(body(r.pr_number)).toMatch(/still on other pages, as they are now:\*\* (`100` on \S+ \(\S+\), ){5}and 2 more\. Where/);
  });

  it("never fails the change, whatever goes wrong in looking", async () => {
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const broken = vi.spyOn(PageWords.prototype, "lists").mockImplementation(() => {
      throw new Error("no lists");
    });
    cleanups.push(() => (said.mockRestore(), broken.mockRestore()));
    const r = await service().proposeEdit(RAISE);
    expect(Object.keys(r)).toEqual(["pr_url", "pr_number", "branch"]);
    expect(said.mock.calls.join()).toContain("couldn't look for pages that still say what the change replaced (no lists)");
  });

  describe("a page for one team", () => {
    const secret = () => add("rb-vault-limits", LINE, { acl: "security", owner_team: "security" }, "security");

    it("someone who can't see it is told what they'd be told if it weren't there", async () => {
      const said = async () => {
        const { pr_url: _, branch: __, pr_number, ...rest } = await service().proposeEdit(RAISE);
        return { rest, text: body(pr_number) };
      };
      const without = await said();
      expect(without.rest).toMatchObject({ also_said_in: [GATEWAY] });
      // Thirty of them: so many would make the words common, were they counted.
      for (let n = 0; n < 30; n++) add(`rb-vault-${n}`, LINE, { acl: "security", owner_team: "security" }, "security");
      expect(await said()).toEqual(without);
    });

    it("no work is done on one its reader can't see: what's read is what would be if it weren't there", async () => {
      /** What `who`'s change reads: each page whose text is, and how long each word's list is. */
      const reads = async (who: string) => {
        const s = service(who);
        const { loaded } = s as unknown as { loaded: { openBodies: Map<{ id: string }, string>; index: object; agentIndex: object } };
        const [texts, lists]: [string[], number[]] = [[], []];
        const read = loaded.openBodies.get.bind(loaded.openBodies);
        loaded.openBodies.get = (p) => (texts.push(p.id), read(p));
        // The search index has every page in it, so nothing may be asked of it.
        const none = new Proxy({}, { get: () => expect.unreachable("the search index was read") });
        loaded.index = loaded.agentIndex = none;
        const real = PageWords.prototype.lists;
        const spy = vi.spyOn(PageWords.prototype, "lists").mockImplementation(function (this: PageWords<unknown>, text, number) {
          const found = real.call(this, text, number);
          lists.push(...found.map((l) => l.length));
          return found;
        });
        const r = await s.proposeEdit(RAISE);
        spy.mockRestore();
        return { named: named(r), texts, lists };
      };
      const without = await reads("alice");
      expect(without).toMatchObject({ named: ["rb-gateway"], texts: expect.arrayContaining(["rb-gateway", "rb-limits"]) });
      expect(without.lists.length).toBeGreaterThan(5);
      for (let n = 0; n < 30; n++) add(`rb-vault-${n}`, LINE, { acl: "security", owner_team: "security" }, "security");
      expect(await reads("alice")).toEqual(without);
      expect((await reads("sam")).texts).toHaveLength(without.texts.length + 32); // theirs too, and the example's own two
    });

    it("a look by its own member, on the load they share, changes nothing for who can't see it", async () => {
      secret();
      const said = async (who: string, loader: RepoLoader) => {
        const { pr_url: _, branch: __, pr_number, ...rest } = await service(who, loader).proposeEdit(RAISE);
        return { rest, text: body(pr_number) };
      };
      const alone = await said("alice", new RepoLoader(acme.root));
      expect(alone.rest).toEqual({ also_said_in: [GATEWAY], note: SAID_NOTES.github });
      const shared = new RepoLoader(acme.root);
      cleanups.push(() => shared.close());
      const member = await said("sam", shared);
      expect(member.rest).toMatchObject({ also_said_in: [GATEWAY], also_said_in_others: 1 });
      expect(await said("alice", shared)).toEqual(alone);
      expect(await said("sam", shared)).toEqual(member);
    });

    it("its own member is told how many, and may go on writing for everyone; the pull request says nothing of it", async () => {
      secret();
      const s = service("sam");
      const r = await s.proposeEdit(RAISE);
      expect(r).toMatchObject({ also_said_in: [GATEWAY], also_said_in_others: 1, note: `${SAID_NOTES.github} ${SAID_OTHERS_NOTE}` });
      expect(JSON.stringify(r) + body(r.pr_number)).not.toContain("vault");
      expect(body(r.pr_number)).toContain(`${STILL}\`100\` on \`rb-gateway\` (\`knowledge/runbooks/rb-gateway.md\`). Where`);
      await expect(s.proposeEdit({ ...RAISE, id: "rb-gateway", edits: [{ old: "two regions", new: "three regions" }] })).resolves.toHaveProperty("pr_number");
    });

    it("alone, it's still counted", async () => {
      secret();
      rmSync(join(acme.root, "knowledge/runbooks/rb-gateway.md"));
      const r = await service("sam").proposeEdit(RAISE);
      expect(r).toMatchObject({ also_said_in_others: 1, note: SAID_OTHERS_NOTE });
      expect(r).not.toHaveProperty("also_said_in");
    });

    it("is named once the session has seen a page of that team's, on a page of theirs", async () => {
      secret();
      add("rb-team-limits", LIMIT, { acl: "security", owner_team: "security" }, "security");
      const path = "knowledge/security/rb-team-limits.md";
      gh.push("main", path, readFileSync(join(acme.root, path), "utf8"));
      const s = service("sam");
      await s.read({ id: "pol-secrets" });
      const r = await s.proposeEdit({ ...RAISE, id: "rb-team-limits" });
      expect(named(r).sort()).toEqual(["rb-gateway", "rb-limits", "rb-vault-limits"]);
      expect(body(r.pr_number)).not.toContain("vault");
    });

    it("isn't told of by a line that names it: the line is as someone who hasn't seen that team's pages is shown it", async () => {
      add("rb-gateway", `${LINE} See [the vault's own](../security/rotate-db-credentials.md).`, { title: "Gateway: [the vault's](../security/rotate-db-credentials.md)" });
      const s = service("sam");
      const r = await s.proposeEdit(RAISE);
      expect(r).toMatchObject({ also_said_in: [{ id: "rb-gateway", title: "Gateway: [restricted page]", snippet: `${SHOWN} See [restricted page].` }] });
      await expect(s.proposeEdit({ ...RAISE, edits: [{ old: "a burst of 200", new: "a burst of 300" }] })).resolves.toHaveProperty("pr_number");
    });

    it("words of its link on the changed page tell nobody else which pages have them", async () => {
      const path = "knowledge/runbooks/rb-limits.md";
      add("rb-limits", "Wait 730 minutes [for the Globex merger to settle](../security/rotate-db-credentials.md).");
      gh.push("main", path, readFileSync(join(acme.root, path), "utf8"));
      add("rb-gateway", "The Globex merger will settle in 730 minutes.");
      const wait = { id: "rb-limits", edits: [{ old: "730", new: "800" }], reason: "r" };
      expect(await service().proposeEdit(wait)).not.toHaveProperty("note");
      expect(await service("sam").proposeEdit(wait)).toMatchObject({ also_said_in_others: 1 });
    });

    it("isn't told of by a new text that names it, or a page that isn't there: what someone wrote is read as they wrote it", async () => {
      const told = async (path: string) => {
        const { pr_url: _, branch: __, pr_number, ...rest } = await service().proposeEdit({ ...RAISE, edits: [{ old: "send 100 requests", new: `send 250 requests (knowledge/security/${path}.md)` }] });
        return { rest, still: body(pr_number).includes(STILL) };
      };
      const hidden = await told("rotate-db-credentials");
      expect(hidden).toMatchObject({ rest: { also_said_in: [GATEWAY] }, still: true });
      expect(await told("no-such-page")).toEqual(hidden);
    });

    it("nor by a text that named it in an earlier commit of the same pull request: a guess in two steps", async () => {
      const told = async (path: string) => {
        const s = service();
        const first = await s.proposeEdit({ id: "rb-limits", append: `See knowledge/security/${path}.md first.`, reason: "r" });
        const { pr_url: _, branch: __, pr_number: ___, ...rest } = await s.proposeEdit({ ...RAISE, pr_number: first.pr_number });
        return rest;
      };
      const hidden = await told("rotate-db-credentials");
      expect(hidden).toEqual({ updated: true, also_said_in: [GATEWAY], note: SAID_NOTES.github });
      expect(await told("no-such-page")).toEqual(hidden);
    });

    it("nor by the words of such a name, which count as they wrote them", async () => {
      // Only the name's own words are on this page too, and both names have the same ones.
      add("rb-gateway", "To rotate credentials for the db takes 100 requests.");
      const told = async (path: string) => {
        const s = service();
        const first = await s.proposeEdit({ id: "rb-limits", edits: [{ old: "send 100 requests", new: `send 100 requests (knowledge/security/${path}.md)` }], reason: "r" });
        return named(await s.proposeEdit({ ...RAISE, pr_number: first.pr_number }));
      };
      expect(await told("rotate-db-credentials")).toEqual(["rb-gateway"]);
      expect(await told("db-rotate-credentials")).toEqual(["rb-gateway"]);
    });

    it("a change added to a pull request gets no answer where the page on the default branch has something in it they aren't shown", async () => {
      const path = "knowledge/runbooks/rb-limits.md";
      const text = `${LIMIT} See [the vault's](../security/rotate-db-credentials.md).`;
      add("rb-limits", text);
      gh.push("main", path, readFileSync(join(acme.root, path), "utf8"));
      const s = service();
      const first = await s.proposeEdit({ id: "rb-limits", append: "Ask first.", reason: "r" });
      expect(await s.proposeEdit({ ...RAISE, pr_number: first.pr_number })).not.toHaveProperty("note");
      // Even once their own commit takes it out of the branch.
      expect(named(await service("sam").proposeEdit(RAISE))).toEqual([]);
    });

    /** The limit on the text read set to `lines` lines that say the value, with a number that none of the example's own pages has: they'd be read too. */
    const reading = (lines: number) => {
      const [limit, path, line] = [LIMITS.text, "knowledge/runbooks/rb-limits.md", LINE.replace("100", "730")];
      cleanups.push(() => void (LIMITS.text = limit));
      LIMITS.text = lines * (21 * line.length + 1) + 10 * line.length; // the words' lists, and not half a page more
      add("rb-limits", LIMIT.replace("100", "730"));
      gh.push("main", path, readFileSync(join(acme.root, path), "utf8"));
      rmSync(join(acme.root, "knowledge/runbooks/rb-gateway.md"));
      const said = async (who?: string) => {
        const { pr_url: _, branch: __, pr_number, ...rest } = await service(who).proposeEdit({ ...RAISE, edits: [{ old: "730", new: "900" }] });
        return { rest, text: body(pr_number) };
      };
      return { line: `${line}\n`, said };
    };

    it("a hidden link's words use up none of the text read: at the limit, a page that has them changes nothing", async () => {
      const { line, said } = reading(3);
      for (const n of [1, 2, 3]) add(`rb-region-${n}`, line);
      const most = await said();
      expect(named(most.rest)).toEqual(["rb-region-1", "rb-region-2", "rb-region-3"]);
      add("rb-notes", "[Each merchant may send 730 requests per second](../security/rotate-db-credentials.md)");
      expect(await said()).toEqual(most);
      add("rb-notes", line);
      expect((await said()).rest).toEqual({});
    });

    it("too much text for one reader's look takes nothing from another's", async () => {
      const { line, said } = reading(2);
      add("rb-region-1", line);
      add("rb-vault-1", line, { acl: "security", owner_team: "security" }, "security");
      const both = await said("sam");
      expect(both.rest).toMatchObject({ also_said_in: [{ id: "rb-region-1" }], also_said_in_others: 1 });
      add("rb-vault-2", line, { acl: "security", owner_team: "security" }, "security");
      const past = await said("sam");
      expect(named(past.rest)).toEqual(["rb-region-1"]);
      expect(past.rest).not.toHaveProperty("also_said_in_others");
      expect(past.text).toBe(both.text);
    });

    it("isn't in the text of a pull request that moves the page either", async () => {
      secret();
      const r = await service("sam").proposeEdit({ ...RAISE, move_to: "runbooks/api-limits.md" });
      expect(r).toMatchObject({ also_said_in: [GATEWAY], also_said_in_others: 1 });
      expect(body(r.pr_number)).toContain(`${STILL}\`100\` on \`rb-gateway\` (\`knowledge/runbooks/rb-gateway.md\`). Where`);
    });

    it("words of its link that say the value count for no one, its own team too: no answer, and no time taken, comes of them", async () => {
      const link = "[Each merchant may send 100 requests per second](../security/rotate-db-credentials.md)";
      add("rb-gateway", link);
      const s = service("sam");
      const r = await s.proposeEdit(RAISE);
      expect(r).not.toHaveProperty("note");
      expect(body(r.pr_number)).not.toContain("still on other pages");
      expect(await service().proposeEdit(RAISE)).not.toHaveProperty("note");
    });
  });

  it("gives a line as plain text, with a setting's name whole", async () => {
    add("rb-limits", "Set `MAX_BATCH=100` on the relay, and restart it.");
    gh.push("main", "knowledge/runbooks/rb-limits.md", readFileSync(join(acme.root, "knowledge/runbooks/rb-limits.md"), "utf8"));
    add("rb-gateway", "2. Check that **the relay** has MAX_BATCH=100 set, as [the guide](rb-limits.md) says.");
    const r = await service().proposeEdit({ id: "rb-limits", edits: [{ old: "=100", new: "=500" }], reason: "r" });
    expect(r).toMatchObject({ also_said_in: [{ snippet: "Check that the relay has MAX_BATCH=100 set, as the guide says." }] });
  });

  it("gives a line as it's written where the value is in what a reader isn't shown, such as a link's address", async () => {
    add("rb-limits", "The relay's guide is at https://docs.example.com/relay/v1 for now.");
    gh.push("main", "knowledge/runbooks/rb-limits.md", readFileSync(join(acme.root, "knowledge/runbooks/rb-limits.md"), "utf8"));
    const line = "Read [the relay's guide](https://docs.example.com/relay/v1) first.";
    add("rb-gateway", line);
    expect(await service().proposeEdit({ id: "rb-limits", edits: [{ old: "relay/v1", new: "relay/v2" }], reason: "r" })).toMatchObject({ also_said_in: [{ snippet: line }] });
  });

  it("goes in the audit log as shown", async () => {
    const events: AuditEvent[] = [];
    const audit = new AuditLog([{ name: "memory", required: true, write: async (e: AuditEvent) => void events.push(e) }], { session: "s", server: { version: "test", repo: "acme/knowledge", commit: null } }, () => NOW, () => {});
    const s = service();
    const identity = new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch }));
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createMcpServer(s).connect(auditTransport(sv, audit, () => identity.get(), { includeQueries: false, log: () => {}, known: () => s.knownValues(), snapshot: () => s.snapshot() }));
    const client = new Client({ name: "agent", version: "1" });
    await client.connect(c);
    cleanups.push(() => void client.close());
    const r = await client.callTool({ name: "propose_edit", arguments: { ...RAISE } });
    expect(r.structuredContent).toMatchObject({ also_said_in: [GATEWAY] });
    expect(events.find((e) => e.kind === "tool_call")).toMatchObject({ tool: "propose_edit", returned: ["rb-gateway"] });
  });
});

describe("propose_edit in a folder with no GitHub repository", () => {
  const LUKE: Identity = { mode: "local", login: "luke", teams: new Set(["platform"]), repoAccess: true, canWrite: true };
  const folder = () => {
    const copy = copyAcme();
    cleanups.push(copy.cleanup);
    limits(copy.root);
    const s = new KnowledgeService(copy.root, fixedIdentity(LUKE), () => NOW);
    cleanups.push(() => s.close());
    return s;
  };

  it("says it after what becomes of the change, to an agent and in the web app", async () => {
    for (const s of [folder(), overHttp(folder())]) {
      const r = await s.proposeEdit(RAISE);
      expect(r).toMatchObject({ applied: true, status: "draft", also_said_in: [GATEWAY] });
      expect((r as { note: string }).note).toMatch(/^`rb-limits` is a draft until .* stays citable\. `also_said_in` lists/);
    }
  });

  it("says nothing there of pull requests", async () => {
    const { note } = (await folder().proposeEdit(RAISE)) as { note: string };
    expect(note.endsWith(` ${SAID_NOTES.folder}`)).toBe(true);
    expect(note).not.toMatch(/pull request/);
  });

  it("doesn't name a page once it's changed there, while the change waits for its team", async () => {
    const s = folder();
    await s.proposeEdit({ id: "rb-gateway", edits: [{ old: "Limit: 100", new: "Limit: 250" }], reason: "r" });
    expect(named(await s.proposeEdit(RAISE))).toEqual([]);
  });
});
