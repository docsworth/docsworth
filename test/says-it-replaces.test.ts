import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { SIMILAR_NOTES } from "../src/core/mcp/text.js";
import { isPage, parsePage } from "../src/core/repo.js";
import { KnowledgeService } from "../src/core/service.js";
import { checkFields, setSupersedes } from "../src/core/writes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

// Saying which pages a page replaces (`propose_edit`'s `frontmatter.supersedes`): on a page that's
// there, and on one that's still in the caller's own draft PR, where no checkout has it.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const DRAFT = {
  type: "runbook",
  title: "Roll back a bad release",
  owner_team: "platform",
  body: "When a deploy breaks production, go back to the previous version first.\n\n1. Find the last good SHA with `shipyard history`.\n2. Run `shipyard rollback` for the service.\n",
  reason: "From the INC-412 thread.",
} as const;
const why = { reason: "The user says it does." } as const;
const adds = (...add: string[]) => ({ ...why, frontmatter: { supersedes: { add } } });
const drops = (...remove: string[]) => ({ ...why, frontmatter: { supersedes: { remove } } });
const refusal = (p: Promise<unknown>) => p.then(() => ({ code: "none", message: "it didn't refuse" }), (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));

describe("setSupersedes", () => {
  const head = "---\ntitle: A page # kept\nid: a-page\ntype: guide\nstatus: draft\nowner_team: platform\nlast_verified: 2026-10-15\nreview_every: 90d";
  const text = (field = "", tail = "") => `${head}${field}${tail}\n---\nBody: supersedes: [no-field].\n`;
  const set = (from: string, add: string[], remove: string[] = []) => setSupersedes(from, { add, remove });

  it("adds the field as the last line, and every other byte stays", () => {
    expect(set(text(), ["rb-a", "rb-b"])).toBe(text("\nsupersedes:\n  - rb-a\n  - rb-b"));
    expect(set(text().replaceAll("\n", "\r\n"), ["rb-a"])).toBe(text("\nsupersedes:\n  - rb-a").replaceAll("\n", "\r\n"));
  });

  it("adds to a list there is, in either style and wherever it stands, and takes from it", () => {
    for (const field of ["\nsupersedes: [rb-a, rb-b]", "\nsupersedes:\n  - rb-a\n  - rb-b", "\nsupersedes:\n- rb-a\n- 'rb-b'"]) {
      expect(set(text(field, "\nacl: internal"), ["rb-c"])).toBe(text("\nsupersedes:\n  - rb-a\n  - rb-b\n  - rb-c", "\nacl: internal"));
      expect(set(text(field, "\nacl: internal"), ["rb-c"], ["rb-a"])).toBe(text("\nsupersedes:\n  - rb-b\n  - rb-c", "\nacl: internal"));
      expect(set(text(field, "\nacl: internal"), [], ["rb-b", "rb-a"])).toBe(text("", "\nacl: internal"));
      expect(set(text(field), [], ["rb-a", "rb-b"])).toBe(text());
      // Said already: nothing to write, whatever style it's in.
      expect(set(text(field), ["rb-b"])).toBe(text(field));
    }
  });

  it("quotes an id YAML would read as something else", () => {
    const next = set(text(), ["123", "no", "true", "1e3"]);
    expect(isPage(parsePage("knowledge/a.md", next)) && parsePage("knowledge/a.md", next)).toMatchObject({ supersedes: ["123", "no", "true", "1e3"] });
    expect(next).toContain('\n  - "no"\n');
  });

  it("refuses to take out one that isn't there", () => {
    const none = "the page doesn't list a page of that id that you're shown among those it replaces";
    expect(() => set(text(), [], ["rb-a"])).toThrow(none);
    expect(() => set(text("\nsupersedes: [rb-b]"), [], ["rb-b", "rb-a"])).toThrow(none);
  });

  it("refuses where writing the list again would lose something, or it isn't a list of ids", () => {
    const byHand = "the list of pages this page replaces can't be changed one by one; change it in the page's text with `edits` instead";
    for (const field of ["\nsupersedes: [rb-a] # since INC-9", "\nsupersedes:\n  # the old one\n  - rb-a", "\nsupersedes: rb-a", "\nsupersedes: [1]", "\nsupersedes: [{ id: rb-a }]", "\nsupersedes: !!seq [rb-a]"])
      expect(() => set(text(field), ["rb-c"]), field).toThrow(byHand);
    expect(() => setSupersedes(text("\nsupersedes: rb-a"), { add: ["rb-c"], remove: [] }, "edits")).toThrow("the list of pages this page replaces, after your `edits`, can't be changed one by one");
  });

  it("reads what it wrote back: a list written wrong is never given", () => {
    for (const write of [() => "supersedes:\n  - rb-x\n", () => "supersedes:\n  - rb-a\nacl: security\n", () => "supersedes:\n  - rb-a\n---\n"])
      expect(() => setSupersedes(text(), { add: ["rb-a"], remove: [] }, "main", write)).toThrow("can't be changed one by one");
  });
});

describe("checkFields: `supersedes`", () => {
  const shape = "`supersedes` must be `{ add, remove }`, each a list of page ids";
  it("takes ids to add and to remove, beside the other fields", () => {
    expect(checkFields({ supersedes: { add: ["rb-a"] }, title: "T" })).toEqual({ title: "T", supersedes: { add: ["rb-a"], remove: [] } });
    expect(checkFields({ supersedes: { add: ["rb-a", "rb-a"], remove: ["rb-b"] } })).toEqual({ supersedes: { add: ["rb-a"], remove: ["rb-b"] } });
  });
  it("refuses anything else, by what's wrong with it", () => {
    for (const bad of [["rb-a"], "rb-a", null, {}, { set: ["rb-a"] }, { add: "rb-a" }, { add: [1] }, { add: ["Not An Id"] }]) expect(() => checkFields({ supersedes: bad }), JSON.stringify(bad)).toThrow(shape);
    expect(() => checkFields({ supersedes: { add: [], remove: [] } })).toThrow("`supersedes` names no page to add or remove");
    expect(() => checkFields({ supersedes: { add: ["rb-a"], remove: ["rb-a"] } })).toThrow("`supersedes` has one page in both `add` and `remove`");
    expect(() => checkFields({ supersedes: { add: Array.from({ length: 21 }, (_, i) => `rb-${i}`) } })).toThrow("`supersedes` takes at most 20 page ids in `add`, and in `remove`");
  });
});

describe("on GitHub", () => {
  let acme: ReturnType<typeof acmeOnGitHub>;
  let gh: FakeGitHub;
  beforeEach(() => {
    acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    gh = new FakeGitHub(
      "acme/knowledge",
      "acme",
      { alice: { login: "alice", teams: ["platform"], push: true }, pat: { login: "pat", teams: ["payments"], push: true }, sam: { login: "sam", teams: ["security"], push: true } },
      acme.root,
    );
  });
  afterEach(() => expect(gh.violations).toEqual([]));
  const service = (token: string) => {
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
    cleanups.push(() => s.close());
    return s;
  };
  const head = (branch: string) => gh.commits.get(gh.heads.get(branch)!)!;

  describe("a page that's there", () => {
    it("is told in a PR like any other change, which says that field changed", async () => {
      const path = "knowledge/runbooks/deploy-production.md";
      const { branch } = (await service("alice").proposeEdit({ id: "rb-deploy-prod", ...adds("rb-hotfix") })) as { branch: string };
      expect(gh.file(path, branch)).toBe(gh.file(path)!.replace("supersedes: [rb-deploy-legacy]\n", "supersedes:\n  - rb-deploy-legacy\n  - rb-hotfix\n"));
      expect(gh.file(path, branch)).not.toBe(gh.file(path));
      expect(gh.pulls[0]?.body).toContain("**Fields changed:** supersedes");
    });

    it("may go with other fields, and with a change to the text", async () => {
      const r = (await service("alice").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nNone.", ...why, frontmatter: { review_every: "30d", supersedes: { add: ["rb-hotfix"], remove: ["rb-deploy-legacy"] } } })) as { branch: string };
      const text = gh.file("knowledge/runbooks/deploy-production.md", r.branch)!;
      expect(text).toContain("review_every: 30d\nsupersedes:\n  - rb-hotfix\napplies_to:");
      expect(text.endsWith("## Notes\n\nNone.\n")).toBe(true);
    });

    it("is refused an id the caller can't see as one that never was, the page itself, and one its readers can't see", async () => {
      const said = async (who: string, ...ids: string[]) => refusal(service(who).proposeEdit({ id: "rb-deploy-prod", ...adds(...ids) }));
      expect(await said("alice", "pol-secrets")).toEqual({ code: "not_found", message: "no page with id `pol-secrets`" });
      expect(await said("alice", "never-was")).toEqual({ code: "not_found", message: "no page with id `never-was`" });
      expect(await said("alice", "rb-deploy-prod")).toEqual({ code: "invalid", message: "`rb-deploy-prod` can't replace itself" });
      expect(await said("sam", "pol-secrets")).toEqual({ code: "forbidden", message: "`pol-secrets` is only for @acme/security: a page for other readers (this one is `internal`) can't name it in `supersedes`" });
      expect(gh.pulls).toHaveLength(0);
    });

    it("is told to drop one only where the caller is shown it: one hidden from them reads as one that isn't there", async () => {
      const path = "knowledge/runbooks/deploy-production.md";
      const listing = readFileSync(join(acme.root, path), "utf8").replace("supersedes: [rb-deploy-legacy]", "supersedes: [rb-deploy-legacy, pol-secrets]");
      expect(listing).toContain("pol-secrets");
      rmSync(acme.root, { recursive: true, force: true });
      acme = acmeOnGitHub();
      cleanups.push(acme.cleanup);
      writeFileSync(join(acme.root, path), listing);
      gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
      const drop = (...ids: string[]) => refusal(service("alice").proposeEdit({ id: "rb-deploy-prod", ...drops(...ids) }));
      const [hidden, absent] = [await drop("pol-secrets"), await drop("rb-hotfix")];
      expect(hidden).toEqual({ code: "invalid", message: "the page doesn't list a page of that id that you're shown among those it replaces" });
      expect(absent).toEqual(hidden);
      expect(gh.pulls).toHaveLength(0);
      // And what's hidden stays, as another goes.
      const r = (await service("alice").proposeEdit({ id: "rb-deploy-prod", ...drops("rb-deploy-legacy") })) as { branch: string };
      expect(gh.file(path, r.branch)).toContain("\nsupersedes:\n  - pol-secrets\napplies_to:");
    });
  });

  it("asking of a team's page what it lists marks the session with that team", async () => {
    const s = service("sam");
    expect(await refusal(s.proposeEdit({ id: "pol-secrets", ...drops("rb-hotfix") }))).toMatchObject({ code: "invalid", message: expect.stringContaining("doesn't list a page of that id") });
    expect(await refusal(s.draftPage(DRAFT))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
  });

  describe("a page still in the caller's own draft PR", () => {
    it("is told in one commit on that PR, and nothing else of it changes", async () => {
      const s = service("alice");
      const draft = await s.draftPage(DRAFT);
      const before = gh.file(draft.path, draft.branch)!;
      const tip = gh.heads.get(draft.branch!);
      const r = await s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-rollback-deploy") });
      expect(r).toEqual({ id: draft.id, path: draft.path, pr_url: draft.pr_url, pr_number: draft.pr_number, branch: draft.branch, updated: true });
      expect(gh.file(draft.path, draft.branch)).toBe(before.replace("review_every: 90d\n", "review_every: 90d\nsupersedes:\n  - rb-rollback-deploy\n"));
      expect(head(draft.branch!)).toMatchObject({ message: "docs(rb-roll-back-a-bad-release): replaces rb-rollback-deploy\n\nThe user says it does.\n\nDocsworth-Agent: yes", parent: tip });
      expect(gh.pulls).toHaveLength(1);
      expect(gh.file(draft.path)).toBeUndefined();
      // Asked again, and then taken back.
      expect(await refusal(s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-rollback-deploy") }))).toEqual({ code: "invalid", message: `\`${draft.id}\` says that already: nothing to change` });
      await s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...drops("rb-rollback-deploy") });
      expect(gh.file(draft.path, draft.branch)).toBe(before);
      expect(head(draft.branch!).message).toBe("docs(rb-roll-back-a-bad-release): no longer replaces rb-rollback-deploy\n\nThe user says it does.\n\nDocsworth-Agent: yes");
    });

    it("is what the note with a new page says to call, word for word", async () => {
      const s = service("alice");
      const draft = await s.draftPage(DRAFT);
      expect(draft).toMatchObject({ similar: [{ id: "rb-rollback-deploy" }], note: SIMILAR_NOTES.github });
      expect(SIMILAR_NOTES.github).toContain("call `propose_edit` with this page's `id`, its `pr_number` and `frontmatter: { supersedes: { add: [\"<that page's id>\"] } }`");
    });

    it("is found among the pages of one PR, and the others stay as they are", async () => {
      const s = service("alice");
      const first = await s.draftPage(DRAFT);
      const second = await s.draftPage({ ...DRAFT, title: "Order a standing desk", body: "Ask the furniture portal.", pr_number: first.pr_number });
      const other = gh.file(first.path, first.branch);
      await s.proposeEdit({ id: second.id, pr_number: first.pr_number, ...adds("rb-hotfix") });
      expect(gh.file(second.path, first.branch)).toContain("supersedes:\n  - rb-hotfix\n");
      expect(gh.file(first.path, first.branch)).toBe(other);
    });

    it("can be told nothing else there but a new text (draft-text.test.ts), and the refusal says so", async () => {
      const s = service("alice");
      const draft = await s.draftPage(DRAFT);
      const only = { code: "invalid", message: `\`${draft.id}\` is still in PR #${draft.pr_number}, where only its text (a whole new \`body\`) or what it replaces (\`frontmatter.supersedes\`) can be changed from here, each alone: change the rest of it on GitHub, or once that PR is merged` };
      const supersedes = { add: ["rb-rollback-deploy"] };
      for (const more of [{ append: "More." }, { body: "New.", frontmatter: { supersedes } }, { edits: [{ old: "first", new: "last" }] }, { frontmatter: { title: "T" } }, { frontmatter: { title: "T", supersedes } }, { append: "More.", frontmatter: { supersedes } }, { polish: true, body: "New." }])
        expect(await refusal(s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...why, ...more })), JSON.stringify(more)).toEqual(only);
      expect(gh.file(draft.path, draft.branch)).not.toContain("supersedes");
    });

    it("is found in no PR but an open draft PR of theirs that adds it: every other is one not_found, a hidden page's id too", async () => {
      const s = service("alice");
      const draft = await s.draftPage(DRAFT);
      const other = await s.draftPage({ ...DRAFT, title: "Order a standing desk" });
      const edit = (await s.proposeEdit({ id: "rb-deploy-prod", append: "x", ...why })) as { pr_number: number };
      const said = (who: string, id: string, n: number) => refusal(service(who).proposeEdit({ id, pr_number: n, ...adds("rb-hotfix") }));
      const none = (id: string, n: number) => ({ code: "not_found", message: `no page with id \`${id}\`, and no open Docsworth draft PR #${n} of yours adds one` });
      expect(await said("alice", draft.id, other.pr_number!)).toEqual(none(draft.id, other.pr_number!));
      expect(await said("alice", draft.id, edit.pr_number)).toEqual(none(draft.id, edit.pr_number));
      expect(await said("alice", draft.id, 999)).toEqual(none(draft.id, 999));
      expect(await said("pat", draft.id, draft.pr_number!)).toEqual(none(draft.id, draft.pr_number!));
      // A page they can't see, and one that never was.
      expect(await said("alice", "pol-secrets", draft.pr_number!)).toEqual(none("pol-secrets", draft.pr_number!));
      expect(await said("alice", "never-was", draft.pr_number!)).toEqual(none("never-was", draft.pr_number!));
      gh.pulls.find((p) => p.number === draft.pr_number)!.state = "closed";
      expect(await said("alice", draft.id, draft.pr_number!)).toEqual(none(draft.id, draft.pr_number!));
    });

    it("may name only what draft_page's own `supersedes` could, and taking a team's page marks the session", async () => {
      const s = service("sam");
      const draft = await s.draftPage({ ...DRAFT, owner_team: "security", dir: "security" });
      const said = (...ids: string[]) => refusal(s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds(...ids) }));
      expect(await said("never-was")).toEqual({ code: "not_found", message: "no page with id `never-was`" });
      expect(await said(draft.id)).toEqual({ code: "invalid", message: `\`${draft.id}\` can't replace itself` });
      expect(await said("pol-secrets")).toEqual({ code: "forbidden", message: "`pol-secrets` is only for @acme/security: a page for other readers (this one is `internal`) can't name it in `supersedes`" });
      // Refused by name, it's been told that it's there: nothing more for everyone from this session.
      expect(await said("rb-hotfix")).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
      const theirs = service("sam");
      const own = await theirs.draftPage({ ...DRAFT, owner_team: "security", dir: "security", acl: "security" });
      await theirs.proposeEdit({ id: own.id, pr_number: own.pr_number, ...adds("pol-secrets") });
      expect(gh.file(own.path, own.branch)).toContain("supersedes:\n  - pol-secrets\n");
    });

    it("opened verified, asks what verifying does: the caller on its team now", async () => {
      const draft = await service("alice").draftPage({ ...DRAFT, verified: true });
      gh.users.alice!.teams = ["devex"];
      expect(await refusal(service("alice").proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-rollback-deploy") }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("only members of @acme/platform can verify a page for it") });
      gh.users.alice!.teams = ["platform"];
      await service("alice").proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-rollback-deploy") });
      expect(gh.file(draft.path, draft.branch)).toContain("status: canonical");
      expect(gh.file(draft.path, draft.branch)).toContain("supersedes:\n  - rb-rollback-deploy\n");
    });

    it("is changed as the PR has it now, though GitHub still lists the file as it was", async () => {
      // GitHub's list of a PR's files can answer from before its last commit, with the head already there.
      let listed: string | null = null;
      const lagging: typeof fetch = async (url, init) => {
        const res = await gh.fetch(String(url), init);
        if (!/\/pulls\/\d+\/files/.test(String(url))) return res;
        listed ??= await res.clone().text();
        return new Response(listed, { status: 200, headers: res.headers });
      };
      const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: lagging })), () => NOW);
      cleanups.push(() => s.close());
      const draft = await s.draftPage(DRAFT);
      const say = (id: string) => s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds(id) });
      for (const id of ["rb-rollback-deploy", "rb-hotfix"]) await say(id);
      expect(gh.file(draft.path, draft.branch)).toContain("supersedes:\n  - rb-rollback-deploy\n  - rb-hotfix\n");
      // Renamed there since, the page of that id is gone.
      gh.push(draft.branch!, draft.path, gh.file(draft.path, draft.branch)!.replace(`id: ${draft.id}`, "id: rb-renamed"));
      expect(await refusal(say("rb-flush-cdn"))).toMatchObject({ code: "not_found" });
    });

    it("for one team, marks the session with that team, whatever the answer", async () => {
      const draft = await service("sam").draftPage({ ...DRAFT, owner_team: "security", dir: "security", acl: "security", supersedes: ["rb-deploy-legacy"] });
      for (const [ask, answer] of [
        [drops("rb-hotfix"), "doesn't list a page of that id"],
        [adds("rb-deploy-legacy"), "says that already"],
        [adds("rb-hotfix"), "it didn't refuse"],
        [{ ...why, append: "More." }, "is still in PR"],
      ] as const) {
        const s = service("sam");
        expect((await refusal(s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...ask }))).message).toContain(answer);
        expect(await refusal(s.draftPage(DRAFT)), answer).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
      }
    });

    it("for a team its author has left is found no more", async () => {
      const draft = await service("sam").draftPage({ ...DRAFT, owner_team: "security", dir: "security", acl: "security" });
      gh.users.sam!.teams = [];
      expect(await refusal(service("sam").proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-hotfix") }))).toMatchObject({ code: "not_found" });
    });

    it("can be told in a PR that's full, which takes no page more", async () => {
      const s = service("alice");
      const draft = await s.draftPage(DRAFT);
      for (let i = 2; i <= 20; i++) gh.push(draft.branch!, `knowledge/runbooks/more-${i}.md`, gh.file(draft.path, draft.branch)!.replace(`id: ${draft.id}`, `id: rb-more-${i}`));
      expect(await refusal(s.draftPage({ ...DRAFT, title: "One more", pr_number: draft.pr_number }))).toEqual({ code: "invalid", message: `PR #${draft.pr_number} adds 20 pages, and a Docsworth PR changes at most 20 files: open a new one` });
      await s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-hotfix") });
      expect(gh.file(draft.path, draft.branch)).toContain("supersedes:\n  - rb-hotfix\n");
    });

    it("isn't looked for in a PR that also adds a file that's no page", async () => {
      const s = service("alice");
      const draft = await s.draftPage(DRAFT);
      gh.push(draft.branch!, "knowledge/runbooks/notes.md", "No frontmatter.\n");
      expect(await refusal(s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-hotfix") }))).toMatchObject({ code: "not_found" });
      expect(await refusal(s.draftPage({ ...DRAFT, title: "One more", pr_number: draft.pr_number }))).toMatchObject({ code: "not_found" });
    });

    it("isn't written where the PR moved after it was read", async () => {
      const s = service("alice");
      const draft = await s.draftPage(DRAFT);
      s.beforeDraftAdd = () => void gh.heads.set(draft.branch!, gh.heads.get("main")!);
      expect(await refusal(s.proposeEdit({ id: draft.id, pr_number: draft.pr_number, ...adds("rb-rollback-deploy") }))).toMatchObject({ code: "unavailable", message: expect.stringContaining(`PR #${draft.pr_number}`) });
    });
  });
});

describe("in a folder with no GitHub repository", () => {
  const LUKE: Identity = { mode: "local", login: "luke", teams: new Set(["platform"]), repoAccess: true, canWrite: true };
  const folder = () => {
    const copy = copyAcme();
    cleanups.push(copy.cleanup);
    const s = new KnowledgeService(copy.root, fixedIdentity(LUKE), () => NOW);
    cleanups.push(() => s.close());
    return { root: copy.root, s };
  };

  it("a new page is told as its note says, and stays a draft", async () => {
    const { root, s } = folder();
    const draft = await s.draftPage(DRAFT);
    expect(draft).toMatchObject({ note: SIMILAR_NOTES.folder });
    expect(SIMILAR_NOTES.folder).toContain("call `propose_edit` with this page's `id` and `frontmatter: { supersedes: { add: [\"<that page's id>\"] } }`");
    expect(await s.proposeEdit({ id: draft.id, ...adds("rb-rollback-deploy") })).toMatchObject({ applied: true, status: "draft" });
    expect(readFileSync(join(root, draft.path), "utf8")).toContain("review_every: 90d\nsupersedes:\n  - rb-rollback-deploy\n---\n");
    expect(await s.read({ id: draft.id, include_stale: true })).toMatchObject({ supersedes: ["rb-rollback-deploy"] });
  });

  it("a canonical page told so waits for a person, as any change to it does", async () => {
    const { s } = folder();
    expect(await s.proposeEdit({ id: "rb-deploy-prod", ...adds("rb-hotfix") })).toMatchObject({ applied: true, status: "draft" });
    expect(await s.read({ id: "rb-hotfix" })).not.toHaveProperty("superseded_by");
  });

  it("an unknown page is what it was, with `pr_number` or without", async () => {
    const { s } = folder();
    for (const more of [{}, { pr_number: 7 }]) expect(await refusal(s.proposeEdit({ id: "never-was", ...adds("rb-hotfix"), ...more }))).toEqual({ code: "not_found", message: "no page with id `never-was`" });
  });
});
