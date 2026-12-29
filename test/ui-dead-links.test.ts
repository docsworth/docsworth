import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { AROUND_LINK, deadLinks } from "../src/core/dead-links.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService, LINKS_A_PAGE } from "../src/core/service.js";
import { copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// ui_dead_links and ui_link_check: the links that lead to no page the reader can see. That a hidden page
// and a missing one are one answer, and what each marks, over generated pages: dead-links.property.test.ts.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const on = (...teams: string[]): Identity => ({ ...LOCAL_IDENTITY, teams: new Set(teams) });
function repo(files: Record<string, string>) {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), text);
  }
  return acme.root;
}
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const service = (root: string, who: Identity = on("platform")) => {
  const s = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  cleanups.push(() => s.close());
  return s;
};
const at = (id: string) => `knowledge/onboarding/${id}.md`;
const VAULT = "[the vault](../security/rotate-db-credentials.md)";
const GONE = "[the old guide](./deploy-old-guide.md)";

describe("deadLinks: where a page's text reads [restricted page]", () => {
  const words = (md: string, title = "Page") => deadLinks(md, title).links.map((l) => l.text);

  it("is each place the page view shows it, with the words around it", () => {
    expect(words("Read [restricted page] first.\n\n- then [restricted page]\n\n| a | b |\n| --- | --- |\n| [restricted page] | x |\n")).toEqual([
      "Read [restricted page] first. then\u2026",
      "\u2026first. then [restricted page] a | b\u2026",
      "\u2026a | b [restricted page] | x",
    ]);
    expect(words("Nothing here, nor in a <!-- [restricted page] --> comment.")).toEqual([]);
  });

  it("cuts the words at a space, and never inside a character", () => {
    const [text] = words(`${"left ".repeat(40)}[restricted page]${" right".repeat(40)}`);
    expect(text).toMatch(/^\u2026(?:left )+\[restricted page\](?: right)+\u2026$/);
    expect(text!.length).toBeLessThanOrEqual(2 * AROUND_LINK + "[restricted page]".length + 2);
    // A letter of two units, at each place the cut could fall in it.
    for (const [a, b] of [["", ""], ["x", "x"]]) for (const wide of words(`${"\u{1d504}".repeat(60)}${a}[restricted page]${b}${"\u{1d504}".repeat(60)}`)) expect(wide).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });

  it("says the heading each is under, the title line's counted", () => {
    const r = deadLinks("# Page\n\n[restricted page]\n\n## A\n\nsee [restricted page]\n\n### [restricted page]\n", "Page");
    expect(r.headings).toEqual(["Page", "A", "[restricted page]"]);
    expect(r.links.map((l) => l.heading)).toEqual([-1, 1, 2]);
  });
});

describe("ui_dead_links", () => {
  it("lists the pages a person's teams own, with the first places, how many there are, and the headings the app links them by", async () => {
    const root = repo({
      [at("plan")]: page({ id: "plan", title: "Plan" }, `# Plan\n\n${GONE}\n\n## Next\n\n${VAULT}\n`),
      [at("many")]: page({ id: "many", title: "Many" }, Array.from({ length: LINKS_A_PAGE + 2 }, () => GONE).join("\n\n")),
      [at("fine")]: page({ id: "fine", title: "Fine" }, "[on call](on-call.md)"),
      [at("theirs")]: page({ id: "theirs", title: "Theirs", owner_team: "payments" }, GONE),
      [at("retired")]: page({ id: "retired", title: "Retired", status: "deprecated" }, GONE),
      // Their team's, and for another team alone: neither listed nor counted.
      [at("hidden")]: page({ id: "hidden", title: "Hidden", acl: "security" }, GONE),
    });
    const r = await service(root).uiDeadLinks();
    expect(r).toMatchObject({ total: 2, others: 0, unread: 0 });
    const [many, plan] = r.pages;
    expect(many).toMatchObject({ id: "many", title: "Many", links: LINKS_A_PAGE + 2, headings: [] });
    expect(many!.places).toHaveLength(LINKS_A_PAGE);
    expect(plan).toMatchObject({ id: "plan", links: 2, headings: ["Plan", "Next"], places: [{ text: "[restricted page]" }, { text: "Next [restricted page]", heading: 1 }] });
    // The other team's own, and no one's for a person on no team.
    expect((await service(root, on("payments")).uiDeadLinks()).pages.map((p) => p.id)).toContain("theirs");
    expect(await service(root, on()).uiDeadLinks()).toMatchObject({ pages: [], total: 0, others: 0 });
  });

  it("by itself lists only pages whose reading would add nothing, and counts the rest", async () => {
    const root = repo({
      [at("open")]: page({ id: "open" }, GONE),
      [at("ours")]: page({ id: "ours", acl: "platform" }, GONE),
      [at("names")]: page({ id: "names" }, `${GONE}\n\n${VAULT}`),
      [at("says")]: page({ id: "says", description: `Before ${VAULT}` }, GONE),
      [at("titled")]: page({ id: "titled", title: `After ${VAULT}` }, GONE),
    });
    // On security too: three of the pages name its page, which this person can see.
    const s = service(root, on("platform", "security"));
    expect(await s.uiDeadLinks()).toMatchObject({ pages: [{ id: "open" }], total: 1, others: 4 });
    expect(taintOf(s)).toEqual([]);
    const all = await s.uiDeadLinks({ all: true });
    expect(all.pages.map((p) => p.id).sort()).toEqual(["names", "open", "ours", "says", "titled"]);
    expect(all).toMatchObject({ total: 5, others: 0 });
    expect(taintOf(s)).toEqual(["platform", "security"]);
  });

  it("answers to `read`", async () => {
    const root = repo({ ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\npolicy:\n  tools:\n    read: { teams: [security] }\n" });
    await expect(service(root).uiDeadLinks()).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("ui_link_check", () => {
  const paths = ["knowledge/onboarding/on-call.md", "knowledge/security/rotate-db-credentials.md", "knowledge/onboarding/not-here.md", "knowledge/services/ledger/index.md"];

  it("gives the paths that are no page the person can see, a hidden one as a missing one, each once", async () => {
    const root = repo({ "knowledge/onboarding/broken.md": "---\ntitle: Broken\n---\nNo valid frontmatter.\n" });
    const s = service(root);
    expect(await s.uiLinkCheck({ paths: [...paths, ...paths, "knowledge/onboarding/broken.md", "", "../x", "knowledge/onboarding"] })).toMatchObject({
      none: ["knowledge/security/rotate-db-credentials.md", "knowledge/onboarding/not-here.md", expect.any(String), "knowledge/onboarding/broken.md", "", "../x", "knowledge/onboarding"].filter((x) => x !== undefined),
      others: 0,
    });
    expect(taintOf(s)).toEqual([]);
  });

  it("counts a page of another audience the person can see, and marks nothing for it", async () => {
    const s = service(repo({}), on("platform", "security"));
    const asked = { paths: ["knowledge/onboarding/on-call.md", "knowledge/security/rotate-db-credentials.md"] };
    expect(await s.uiLinkCheck(asked)).toEqual({ none: [], others: 1 });
    expect(await s.uiLinkCheck({ ...asked, with_acl: "platform" })).toEqual({ none: [], others: 1 });
    expect(taintOf(s)).toEqual([]);
    // Written on that audience's own page it's no other's, and says one is there: marked as any page given is.
    expect(await s.uiLinkCheck({ ...asked, with_acl: "Security" })).toEqual({ none: [], others: 0 });
    expect(taintOf(s)).toEqual(["security"]);
  });
});
