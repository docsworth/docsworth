import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService, type ToolError } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

// ui_page's `can_verify`, by which the app puts Verify in sight: there where verify, asked at the version
// on screen, takes the page from this person, and nowhere else.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const POLICIES = {
  none: "",
  "verify is security's": "\npolicy:\n  tools:\n    verify:\n      teams: [security]\n",
  "no writes": "\npolicy:\n  writes: disabled\n",
} as const;
/** How verify refuses a page for who asks, or for its status: not for its version, or what GitHub says. */
const REFUSED = /only members of|isn't allowed|policy|disabled|no push access|push access|need github\.repo|deprecated/;

/**
 * Of each owner, audience and status one page `who` can see, whether it's said they can verify it, and
 * whether verify then takes it. (Neither reads what a session has seen, so one asks of them all.)
 */
async function compare(root: string, s: KnowledgeService) {
  s.surface = "http";
  const kinds = new Map(loadRepo(root).pages.map((p) => [`${p.owner_team} ${p.acl} ${p.status}`, p.id]));
  const said = new Map<string, { can: boolean; version?: string }>();
  for (const id of kinds.values()) {
    const page = (await s.uiPage({ id }).catch(() => null)) as { can_verify?: true; version?: string } | null;
    if (page) said.set(id, { can: page.can_verify === true, version: page.version });
  }
  const took = new Map<string, boolean>();
  for (const [id, { version }] of said) {
    const refusal = await s.verify({ id, version }).then(() => null, (e: unknown) => (e as ToolError).message);
    if (refusal !== null) expect(refusal, id).toMatch(REFUSED);
    took.set(id, refusal === null);
  }
  return { said: Object.fromEntries([...said].map(([id, { can }]) => [id, can])), took: Object.fromEntries(took) };
}

describe("can_verify is what verify would do", () => {
  const people: [string, string[], boolean][] = [
    ["alice", ["platform"], true],
    ["pia", ["payments", "security"], true],
    ["reader", ["platform", "payments"], false],
    ["nina", [], true],
  ];

  it.each(Object.keys(POLICIES) as (keyof typeof POLICIES)[])("in a folder, by policy: %s", async (policy) => {
    let yes = 0;
    for (const [login, teams, canWrite] of people) {
      const who: Identity = { ...LOCAL_IDENTITY, login, teams: new Set(teams), canWrite };
      const acme = copyAcme();
      cleanups.push(acme.cleanup);
      const config = join(acme.root, ".knowledge/config.yaml");
      writeFileSync(config, readFileSync(config, "utf8") + POLICIES[policy]);
      const { said, took } = await compare(acme.root, new KnowledgeService(acme.root, fixedIdentity(who), () => NOW));
      expect(said, login).toEqual(took);
      yes += Object.values(said).filter(Boolean).length;
    }
    if (policy === "no writes") expect(yes).toBe(0);
    else expect(yes).toBeGreaterThan(3);
  }, 60_000);

  it("on GitHub, where the team and the push access are GitHub's word", async () => {
    let yes = 0;
    for (const [login, teams, push] of people) {
      const acme = acmeOnGitHub();
      const gh = new FakeGitHub("acme/knowledge", "acme", { [login]: { login, teams, push } }, acme.root);
      cleanups.push(() => {
        acme.cleanup();
        expect(gh.violations).toEqual([]);
      });
      const { said, took } = await compare(acme.root, new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(login, { fetch: gh.fetch, sleep: async () => {} })), () => NOW));
      expect(said, login).toEqual(took);
      yes += Object.values(said).filter(Boolean).length;
    }
    expect(yes).toBeGreaterThan(3);
  }, 60_000);

  it("isn't said where no GitHub is there to ask, and is never on what agents read", async () => {
    const acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    const s = new KnowledgeService(acme.root, fixedIdentity({ ...LOCAL_IDENTITY, login: "luke", teams: new Set(["platform"]), canWrite: true }), () => NOW);
    expect(await s.uiPage({ id: "rb-deploy-prod" })).not.toHaveProperty("can_verify");
    expect(await s.read({ id: "rb-deploy-prod" })).not.toHaveProperty("can_verify");
  });
});
