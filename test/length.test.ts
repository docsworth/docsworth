import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { lengthChange, onlyGrew, saidLength } from "../src/core/length.js";
import { LONG_NOTES } from "../src/core/mcp/text.js";
import { KnowledgeService } from "../src/core/service.js";
import { LONG_PAGE, saidWords } from "../src/core/words.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, asPr, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// How much a change adds: counted and said, in a pull request's body, and to an agent that only added.

const said = (before: string, after: string) => {
  const c = lengthChange(before, after);
  return c && saidLength(c);
};
/** `n` words, no two of them alike, or like those of another `key`. */
const words = (n: number, key = "w") => Array.from({ length: n }, (_, i) => `${key}${i}`).join(" ");

describe("lengthChange", () => {
  it.each([
    ["only added to, at the end", "One two.", "One two.\n\nThree.", "2 to 3 words. Nothing was removed."],
    ["only added to, at the start and between", "# A\n\nOne.\n\nTwo.\n", "New.\n\n# A\n\nOne.\n\nMore of it.\n\nTwo.\n", "3 to 7 words. Nothing was removed."],
    ["words added in a line", "Wait for it.", "Wait ten minutes for it.", "3 to 5 words: 2 added."],
    ["some of each", "Wait 30 minutes.\n\nThen stop.\n", "Wait 45 minutes.\n\nThen stop, and say so.\n", "5 to 8 words: 4 added, 1 removed."],
    ["as much of each", "Wait 30 minutes.", "Wait 45 minutes.", "3 words, as before: 1 added, 1 removed."],
    ["only cut", "One.\n\nTwo three.\n", "One.\n", "3 to 1 words: 2 removed."],
    ["emptied", "One two.\n", "", "2 to 0 words: 2 removed."],
    ["first written", "", "One two.\n", "0 to 2 words. Nothing was removed."],
    ["a rule taken out for words", "One.\n\n---\n", "One.\n\nTwo three.\n", "1 to 3 words. Nothing was removed."],
    ["commented out, no line of it gone", "One two.\n", "<!--\nOne two.\n-->\n", "2 to 0 words: 2 removed."],
    ["a paragraph moved", "One a b.\n\nTwo c.\n\nThree d.\n", "Two c.\n\nThree d.\n\nOne a b.\n", "7 words, as before: 3 added, 3 removed."],
  ])("%s", (_what, before, after, text) => expect(said(before, after)).toBe(text));

  it("counts the words a reader sees, not a link's address, markup or a comment", () => {
    expect(lengthChange("One two.\n\n<!--\nold note here\n-->\n", "One two.\n\n<!--\nnew note here\n-->\n")).toBeNull();
    expect(said("See it.\n", "See [the **page**](../runbooks/deploy-to-production.md).\n\n<!-- a note to editors -->\n")).toBe("2 to 3 words: 2 added, 1 removed.");
    expect(said("| a | b |\n|---|---|\n| c | d |\n", "| a | b |\n|---|---|\n| c | d |\n| e | f |\n")).toBe("4 to 6 words. Nothing was removed.");
  });

  it("is null where no word changed", () => {
    for (const [a, b] of [["One two.\n", "One two."], ["One two.", "**One** two.\n\n---\n"], ["[One](a.md)", "[One](b.md)"], ["", ""]] as const) expect(lengthChange(a, b)).toBeNull();
  });

  it("never says nothing was removed where a line went, though each of its words is among the new ones", () => {
    const c = lengthChange("Do not restart it.\n", "Do ask first, as it is not safe to restart anything that has users on it.\n")!;
    expect(c).toMatchObject({ moved: { removed: 0 }, kept: false });
    expect(saidLength(c)).toBe("4 to 16 words: 12 added.");
  });

  it("gives the lengths alone where too much changed to compare, in lines or in words, in a bounded time", () => {
    const lines = (n: number, key: string) => Array.from({ length: n }, (_, i) => `${key}${i}\n`).join("");
    expect(said(lines(1200, "a"), lines(1500, "b"))).toBe("1,200 to 1,500 words.");
    expect(said(lines(10, "a"), lines(10, "a") + lines(1001, "b"))).toBe("10 to 1,011 words.");
    expect(said(words(3000, "a"), words(4000, "b"))).toBe("3,000 to 4,000 words.");
    // Over the lines together, not each: 40 of 60 words, all others, are 4,800 words apart.
    const paragraphs = (key: string) => Array.from({ length: 40 }, (_, i) => `${words(60, `${key}${i}x`)}\n\nsame ${i}\n\n`).join("");
    expect(said(paragraphs("a"), paragraphs("b"))).toBe("2,480 words, as before.");
    // A page twice as long again, and only added to, is compared whatever its length.
    expect(said(words(5000), `${words(5000)}\n\n${words(6000, "n")}`)).toBe("5,000 to 11,000 words. Nothing was removed.");
  });

  it("knows a change that only made a page longer: by half, by 200 words, of a page of 100, with almost nothing gone", () => {
    const grew = (before: string, after: string) => onlyGrew(lengthChange(before, after)!);
    const more = (n: number) => `\n${words(n, "n")}\n`;
    expect(grew(words(800), `${words(800)}\n${more(399)}`)).toBe(false); // half as long again
    expect(grew(words(800), `${words(800)}\n${more(400)}`)).toBe(true);
    expect(grew(words(300), `${words(300)}\n${more(199)}`)).toBe(false); // 200 words
    expect(grew(words(300), `${words(300)}\n${more(200)}`)).toBe(true);
    expect(grew(words(99), `${words(99)}\n${more(400)}`)).toBe(false); // a stub
    expect(grew(words(100), `${words(100)}\n${more(400)}`)).toBe(true);
    // 20 of 400 words gone, then 21.
    expect(grew(words(400), words(380) + more(400))).toBe(true);
    expect(grew(words(400), words(379) + more(400))).toBe(false);
    expect(grew(words(3000, "a"), words(6000, "b"))).toBe(false); // not known
  });
});

const ID = "rb-deploy-prod";
const PATH = "knowledge/runbooks/deploy-production.md";
const ASKS = /made the page much longer and took almost nothing out: look for what the new text repeats or replaces/;

describe("propose_edit", () => {
  let acme: ReturnType<typeof acmeOnGitHub>;
  let gh: FakeGitHub;
  beforeEach(() => {
    acme = acmeOnGitHub();
    gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
  });
  afterEach(() => acme.cleanup());
  /** alice's agent, or alice in the web app. */
  const alice = (client?: string) => {
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })), () => NOW);
    if (client) [s.surface, s.clientName] = ["http", () => client];
    return s;
  };
  const bodyOf = (root: string) => readFileSync(join(root, PATH), "utf8").split("\n---\n").slice(1).join("\n---\n");
  const lengthIn = (n: number) => /\n\n\*\*Length:\*\* (.*)\n\n/.exec(gh.pulls.find((p) => p.number === n)!.body)?.[1];

  it("says in the pull request how long the page was and is, and what went", async () => {
    const small = asPr(await alice().proposeEdit({ id: ID, edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], reason: "r" }));
    expect(lengthIn(small.pr_number)).toMatch(/^\d+ words, as before: 1 added, 1 removed\.$/);
    const appended = asPr(await alice().proposeEdit({ id: ID, append: words(300), reason: "r" }));
    const [, was, is] = /^(\d+) to (\d+) words\. Nothing was removed\.$/.exec(lengthIn(appended.pr_number)!)!;
    expect(Number(is) - Number(was)).toBe(300);
    // With files or a move beside it too, but not where the text is as it was.
    const moved = asPr(await alice().proposeEdit({ id: ID, move_to: "runbooks/deploys/production.md", append: "One more.", reason: "r" }));
    expect(lengthIn(moved.pr_number)).toBe(`${was} to ${Number(was) + 2} words. Nothing was removed.`);
    for (const args of [{ move_to: "runbooks/deploys/production.md" }, { frontmatter: { title: "Deploy to prod" } }]) expect(lengthIn(asPr(await alice().proposeEdit({ id: ID, ...args, reason: "r" })).pr_number)).toBeUndefined();
  });

  it("asks an agent that only added to look for what to take out, refusing nothing", async () => {
    const body = `${bodyOf(acme.root)}\n${words(900)}\n`;
    const r = asPr(await alice().proposeEdit({ id: ID, body, reason: "r" }));
    expect(r).toMatchObject({ pr_number: 1, note: expect.stringMatching(ASKS) });
    // Added to its own open PR: by what this change adds to that.
    expect(await alice().proposeEdit({ id: ID, body: `${body}\nOne more.\n`, pr_number: 1, reason: "r" })).not.toHaveProperty("note");
    expect(await alice().proposeEdit({ id: ID, body: `${body}\n${words(1400, "x")}\n`, pr_number: 1, reason: "r" })).toMatchObject({ updated: true, note: expect.stringMatching(ASKS) });
  });

  it("asks it by the text its person is shown: words the page hides from them change nothing", async () => {
    const answer = async (label: number, more: number) => {
      // 399 words, and a link to security's page, which alice is shown as `[restricted page]`.
      const text = `${words(397)}\n\n[${words(label, "hidden")}](../security/rotate-db-credentials.md)\n\nEnd here.\n`;
      acme.cleanup();
      acme = acmeOnGitHub();
      writeFileSync(join(acme.root, "knowledge/runbooks/drain.md"), page({ id: "rb-drain", title: "Drain", type: "runbook", owner_team: "platform" }, text));
      gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
      expect((await alice("docsworth-web").uiPage({ id: "rb-drain" }) as { content: string }).content).toContain("[restricted page]");
      const r = asPr(await alice().proposeEdit({ id: "rb-drain", edits: [{ old: "End here.", new: `End here.\n\n${words(more, "n")}` }], reason: "r" }));
      return { asked: "note" in r, length: lengthIn(r.pr_number) };
    };
    // 401 words as she's shown it: 201 more is by half, 200 isn't, however many the link's label has.
    for (const label of [2, 300]) {
      expect(await answer(label, 201)).toEqual({ asked: true, length: `${399 + label} to ${600 + label} words. Nothing was removed.` });
      expect(await answer(label, 200)).toEqual({ asked: false, length: `${399 + label} to ${599 + label} words. Nothing was removed.` });
    }
  });

  it("asks it whichever page the new text names: one that's hidden, or one that isn't there", async () => {
    // As words, on a line that would be redacted for her: what she wrote is hers to have counted.
    const note = async (named: string) => asPr(await alice().proposeEdit({ id: ID, body: `${bodyOf(acme.root)}\n${words(900)} knowledge/security/${named}.md\n`, reason: "r" })).note;
    const hidden = await note("rotate-db-credentials");
    expect(hidden).toMatch(ASKS);
    expect(await note("no-such-page")).toBe(hidden);
  });

  it.each([
    ["a person in the web app", "docsworth-web", (body: string) => ({ body: `${body}\n${words(900)}\n` })],
    ["an agent asked for an addition", undefined, () => ({ append: words(900) })],
    ["an agent that rewrote it", undefined, () => ({ body: `${words(1500)}\n` })],
    ["an agent that added a little", undefined, (body: string) => ({ body: `${body}\n${words(50)}\n` })],
  ])("asks nothing of %s", async (_who, client, change) => {
    expect(await alice(client).proposeEdit({ id: ID, ...change(bodyOf(acme.root)), reason: "r" })).not.toHaveProperty("note");
  });
});

describe("propose_edit in a folder", () => {
  it("asks it after saying that the change waits, and nothing of a page the session drafted itself", async () => {
    const acme = copyAcme();
    try {
      const who: Identity = { ...LOCAL_IDENTITY, login: "Luke", teams: new Set(["platform"]), canWrite: true };
      const service = () => new KnowledgeService(acme.root, fixedIdentity(who), () => NOW);
      const text = readFileSync(join(acme.root, PATH), "utf8");
      const r = await service().proposeEdit({ id: ID, body: `${text.slice(text.indexOf("\n---\n") + 5)}\n${words(900)}\n`, reason: "r" });
      expect((r as { note: string }).note).toMatch(/^`rb-deploy-prod` is a draft until .* stays citable\. This made the page much longer/);
      const agent = service();
      const draft = { type: "runbook", title: "Drain a node", owner_team: "platform", body: `# Drain a node\n\n${words(150)}\n`, reason: "r" } as const;
      const { id } = await agent.draftPage(draft);
      const longer = { id, body: `${draft.body}\n${words(400, "n")}\n`, reason: "r" };
      expect(await agent.proposeEdit(longer)).not.toHaveProperty("note");
      expect(await service().proposeEdit({ ...longer, body: `${longer.body}\n${words(900, "m")}\n` })).toMatchObject({ note: expect.stringMatching(ASKS) });
    } finally {
      acme.cleanup();
    }
  });
});

describe("draft_page", () => {
  const draft = (n: number) => ({ type: "runbook", title: "Drain a node", owner_team: "platform", body: `# Drain a node\n\n${words(n - 3)}\n`, reason: "r" }) as const;

  it("says a length as the page's byline does", () => {
    expect([0, 1, 640, 2140].map(saidWords)).toEqual(["0 words, 1 min read", "1 word, 1 min read", "640 words, 3 min read", "2,140 words, 9 min read"]);
  });

  it("says in the pull request how long the new page is, and asks an agent to offer a shorter one only past LONG_PAGE words", async () => {
    const acme = acmeOnGitHub();
    try {
      const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
      const alice = (client?: string) => {
        const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })), () => NOW);
        if (client) [s.surface, s.clientName] = ["http", () => client];
        return s;
      };
      const short = await alice().draftPage(draft(LONG_PAGE));
      expect(short).not.toHaveProperty("note");
      expect(gh.pulls[0]!.body).toContain("\n\n**Length when opened:** 1,500 words, 7 min read.\n\n");
      const long = asPr(await alice().draftPage(draft(LONG_PAGE + 1)));
      expect(long.note).toContain(LONG_NOTES.github("1,501 words, 7 min read"));
      expect(gh.pulls[1]!.body).toContain("**Length when opened:** 1,501 words, 7 min read.");
      // A person who saves one in the web app meant it: their pull request says its length, and nothing is asked of them.
      const theirs = await alice("docsworth-web").draftPage(draft(2140));
      expect(JSON.stringify(theirs)).not.toContain("This page is long");
      expect(gh.pulls[2]!.body).toContain("**Length when opened:** 2,140 words, 9 min read.");
      expect(gh.violations).toEqual([]);
    } finally {
      acme.cleanup();
    }
  });

  it("asks for a page added to an open draft pull request too, before the pages it's close to", async () => {
    const acme = acmeOnGitHub();
    try {
      const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
      const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })), () => NOW);
      const first = asPr(await s.draftPage(draft(20)));
      // rb-rollback-deploy's own text, over and over, so that one is named beside it.
      const text = readFileSync(join(acme.root, "knowledge/runbooks/rollback-deploy.md"), "utf8").split("\n---\n").slice(1).join("\n---\n");
      const body = `${text}\n`.repeat(Math.ceil((LONG_PAGE + 100) / lengthChange("", text)!.after));
      const r = await s.draftPage({ ...draft(20), title: "Roll back a deploy", body, pr_number: first.pr_number });
      expect(r).toMatchObject({ pr_number: first.pr_number, similar: expect.arrayContaining([expect.objectContaining({ id: "rb-rollback-deploy" })]) });
      expect((r as { note: string }).note).toMatch(/^This page is long \(1,\d{3} words, \d min read\).*again for it\. `similar` lists pages/s);
    } finally {
      acme.cleanup();
    }
  });

  it("points to propose_edit in a folder, where the page can be changed at once", async () => {
    const acme = copyAcme();
    try {
      const who: Identity = { ...LOCAL_IDENTITY, login: "Luke", teams: new Set(["platform"]), canWrite: true };
      const r = await new KnowledgeService(acme.root, fixedIdentity(who), () => NOW).draftPage(draft(1600));
      expect((r as { note: string }).note).toContain(LONG_NOTES.folder("1,600 words, 7 min read"));
      expect((r as { note: string }).note).not.toContain("pull request");
    } finally {
      acme.cleanup();
    }
  });
});
