import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { lintRepo } from "../src/core/lint.js";
import { buildNewPage, NEW_PAGE_PREFIX } from "../src/core/new-page.js";
import { MAX_TEMPLATES, pageTemplates, TEMPLATE_MAX_BYTES, TEMPLATES_DIR } from "../src/core/page-templates.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService } from "../src/core/service.js";
import { copyAcme, fixedIdentity, NOW, page } from "./helpers.js";
import { ALL_SPACES, ENG_PAGE, SEC_PAGE, serveMirror, writeMirror } from "./mirror-helpers.js";

// A team's own page templates (.knowledge/templates/): which are offered, that everyone is
// offered the same ones, and what lint says of the rest.

let acme: ReturnType<typeof copyAcme>;
beforeEach(() => {
  acme = copyAcme();
});
afterEach(() => acme.cleanup());

const put = (name: string, text: string | Buffer) => {
  mkdirSync(join(acme.root, TEMPLATES_DIR), { recursive: true });
  writeFileSync(join(acme.root, TEMPLATES_DIR, name), text);
};
const REVIEW = "---\ntitle: Incident review\ntype: guide\ndir: onboarding\n---\n## What happened\n\n_In one paragraph, with [the deploy](../runbooks/deploy%2Dproduction.md#rollback)._\n";
const template = (over: Record<string, string>, body = "## Notes\n") => `---\n${Object.entries({ title: "T", type: "guide", ...over }).map(([k, v]) => `${k}: ${v}\n`).join("")}---\n${body}`;
const read = () => pageTemplates(loadRepo(acme.root));
/** What lint says of the templates, as `severity path: message`. */
const linted = () => lintRepo(loadRepo(acme.root), NOW).diagnostics.filter((d) => d.rule === "template").map((d) => `${d.severity} ${d.path}: ${d.message}`);
const refused = (name: string) => {
  const r = read();
  expect(r.templates.map((t) => t.name)).not.toContain(name.replace(/\.md$/, ""));
  return r.problems.find((p) => p.path === `${TEMPLATES_DIR}/${name}` && !p.offered)?.problem;
};

describe("a repository's page templates", () => {
  it("are none, with nothing for lint to say, where there's no directory of them", () => {
    expect(read()).toEqual({ templates: [], problems: [] });
    expect(linted()).toEqual([]);
  });

  it("are read by name: title, type, directory and text, and where the text's links are written from", () => {
    put("incident-review.md", REVIEW);
    put("runbook.md", template({ title: "Our runbook", type: "runbook" }, "\r\n## When\r\n\r\nNow.\r\n"));
    put("service.md", template({ title: "Our service", type: "service" }));
    put(".draft.md", "not one");
    put("notes.txt", "nor this");
    expect(read()).toEqual({
      templates: [
        { name: "incident-review", title: "Incident review", type: "guide", dir: "onboarding", path: "knowledge/onboarding/incident-review.md", body: REVIEW.split("---\n")[2] },
        { name: "runbook", title: "Our runbook", type: "runbook", path: "knowledge/runbooks/runbook.md", body: "## When\n\nNow.\n" },
        { name: "service", title: "Our service", type: "service", path: "knowledge/services/service/index.md", body: "## Notes\n" },
      ],
      problems: [],
    });
    expect(linted()).toEqual([]);
  });

  it("make a page that lints clean where it starts", () => {
    put("incident-review.md", REVIEW);
    const t = read().templates[0]!;
    const built = buildNewPage(loadRepo(acme.root), { type: t.type, title: "The outage", id: `${NEW_PAGE_PREFIX[t.type]}-outage`, slug: "outage", ownerTeam: "devex", status: "draft", dir: t.dir, body: t.body, now: NOW });
    if (!built.ok) throw new Error(JSON.stringify(built.problem));
    writeFileSync(join(acme.root, built.path), built.content);
    expect(lintRepo(loadRepo(acme.root), NOW).diagnostics.filter((d) => d.path === built.path)).toEqual([]);
  });

  it.each([
    ["Upper.md", template({}), "isn't named in lowercase letters, digits and dashes"],
    ["none.md", "## No frontmatter\n", "missing frontmatter block"],
    ["title.md", template({ title: "''" }), "`title` must be one line of 1 to 200 characters"],
    ["adr.md", template({ type: "adr" }), "`type` must be runbook, service, guide or policy; ADRs are written by hand"],
    ["proto.md", template({ type: "constructor" }), "`type` must be runbook, service, guide or policy; ADRs are written by hand"],
    ["runbook.md", template({ type: "guide" }), "is named for the type `runbook`, which it replaces the template of, but its `type` is `guide`"],
    ["up.md", template({ dir: "../.." }), "`dir` must be a relative path under knowledge/ without . or .. segments"],
    ["root.md", template({ dir: "/" }), "`dir` must be a relative path under knowledge/ without . or .. segments"],
    ["lines.md", template({ dir: '"a\\nb"' }), "`dir` must be a relative path under knowledge/ without . or .. segments"],
    ["long.md", template({ dir: `${"/".repeat(16_000)}x` }), "`dir` must be a relative path under knowledge/ without . or .. segments"],
    ["number.md", template({ dir: "7" }), "`dir` must be a relative path under knowledge/ without . or .. segments"],
    ["empty.md", template({}, "\n \n"), "has no text"],
    ["big.md", template({}, "x".repeat(TEMPLATE_MAX_BYTES)), "is over 16 KB"],
    ["binary.md", Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe]), "can't be read as UTF-8 text"],
  ])("aren't offered when lint has an error for them: %s", (name, text, why) => {
    put(name, text);
    expect(refused(name)).toBe(why);
    expect(linted()).toEqual([`error ${TEMPLATES_DIR}/${name}: not offered as a template: ${why}`]);
  });

  it("are read through no link: not a file's, nor the directory's", () => {
    put("real.md", template({}));
    symlinkSync(join(acme.root, "knowledge/index.md"), join(acme.root, TEMPLATES_DIR, "linked.md"));
    expect(refused("linked.md")).toBe("isn't a regular file");
    rmSync(join(acme.root, TEMPLATES_DIR), { recursive: true });
    symlinkSync(join(acme.root, "knowledge/runbooks"), join(acme.root, TEMPLATES_DIR));
    expect(read()).toEqual({ templates: [], problems: [{ path: TEMPLATES_DIR, problem: "isn't a directory of the repository's own that can be read, so no template in it is", offered: false }] });
  });

  it("are none where `.knowledge` is itself a link: read through it only to say so, if it holds any", () => {
    const real = `${acme.root}-knowledge`;
    renameSync(join(acme.root, ".knowledge"), real);
    try {
      symlinkSync(real, join(acme.root, ".knowledge"));
      expect(read()).toEqual({ templates: [], problems: [] });
      put("t.md", template({}));
      expect(read()).toMatchObject({ templates: [], problems: [{ path: TEMPLATES_DIR, offered: false }] });
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it("stop at a number of them, by name", () => {
    for (let i = 0; i <= MAX_TEMPLATES; i++) put(`t-${String(i).padStart(2, "0")}.md`, template({}));
    expect(read().templates).toHaveLength(MAX_TEMPLATES);
    expect(refused("t-50.md")).toBe("is past the first 50 templates, by name");
  });

  it("are offered with a field that isn't read, which lint warns of", () => {
    put("t.md", template({ acl: "security", owner_team: "platform" }));
    expect(read().templates.map((t) => t.name)).toEqual(["t"]);
    expect(linted()).toEqual([`warning ${TEMPLATES_DIR}/t.md: a template has only \`title\`, \`type\` and \`dir\`: \`acl\`, \`owner_team\` does nothing here`]);
  });
});

describe("everyone is offered the same templates, which name only what everyone can see", () => {
  const HIDDEN = "links or names a page that not everyone can see, or that isn't there";
  it.each([
    ["a link", {}, "[keys](../security/rotate-db-credentials.md)\n"],
    ["a definition", {}, "[keys][k]\n\n[k]: ../security/rotate-db-credentials.md\n"],
    ["code", {}, "`knowledge/security/rotate-db-credentials.md`\n"],
    ["the title", { title: "'After ../security/rotate-db-credentials.md'" }, "Text.\n"],
    ["a link to no page", {}, "[x](../security/no-such-page.md)\n"],
  ])("so one that names a team's page isn't offered: %s", (_, over, body) => {
    put("t.md", template(over, body));
    expect(refused("t.md")).toBe(HIDDEN);
  });

  it("nor one whose directory holds only pages not everyone can see; a new directory, or one with a page for all, is fine", () => {
    put("t.md", template({ dir: "security" }));
    put("new.md", template({ dir: "incidents/2026/" }));
    put("top.md", template({ dir: "knowledge/security" })); // the same one, from the repository's top
    // Every page in acme's security directory is the security team's, until its index isn't.
    const at = join(acme.root, "knowledge/security/index.md");
    writeFileSync(at, page({ id: "pol-secrets", type: "policy", title: "Secrets", owner_team: "security", acl: "security" }));
    expect(refused("t.md")).toBe("`dir` names a directory whose pages not everyone can see");
    expect(refused("top.md")).toBe("`dir` names a directory whose pages not everyone can see");
    expect(read().templates.map((t) => [t.name, t.dir])).toEqual([["new", "incidents/2026"]]);
    writeFileSync(at, page({ id: "pol-secrets", type: "policy", title: "Secrets", owner_team: "security" }));
    const paths = () => read().templates.map((t) => [t.name, t.path]);
    expect(paths()).toEqual([["new", "knowledge/incidents/2026/new.md"], ["t", "knowledge/security/t.md"], ["top", "knowledge/security/top.md"]]);
    // Whatever folders are there: one in the root with the root's own name is given in full.
    mkdirSync(join(acme.root, "knowledge/knowledge"));
    writeFileSync(join(acme.root, "knowledge/knowledge/x.md"), page({ id: "gd-x", title: "X", owner_team: "devex" }));
    expect(paths()[2]).toEqual(["top", "knowledge/security/top.md"]);
  });

  it("ui_templates answers a reader on no team and one on every team alike, and taints neither", async () => {
    put("incident-review.md", REVIEW);
    put("t.md", template({}, "[keys](../security/rotate-db-credentials.md)\n"));
    const none: Identity = { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: false };
    const answers = [];
    for (const who of [none, LOCAL_IDENTITY, { ...none, teams: new Set(["security", "platform"]) }]) {
      const s = new KnowledgeService(acme.root, fixedIdentity(who), () => NOW);
      answers.push(await s.uiTemplates());
      expect([...(s as unknown as { tainted: Set<string> }).tainted]).toEqual([]);
    }
    expect(answers[0]!.templates.map((t) => [t.name, t.links])).toEqual([["incident-review", { "knowledge/runbooks/deploy-production.md": "rb-deploy-prod" }]]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it("so one that links a mirrored page only a team can see isn't offered to that team either", async () => {
    await writeMirror(acme.root, ALL_SPACES);
    serveMirror(acme.root);
    put("open.md", template({}, `[the old checklist](${ENG_PAGE.url})\n`));
    put("team.md", template({}, `[rotation](${SEC_PAGE.url})\n`));
    for (const teams of [[], ["security"]]) {
      const s = new KnowledgeService(acme.root, fixedIdentity({ mode: "github", login: "nina", teams: new Set(teams), repoAccess: true, canWrite: false }), () => NOW);
      expect((await s.uiTemplates()).templates.map((t) => t.name)).toEqual(["open"]);
    }
  });

  it("are judged once per text and load, and again when the text or the pages change", async () => {
    put("t.md", template({}, "[ship](../runbooks/deploy-production.md)\n"));
    const s = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const judged = vi.spyOn(s as unknown as { pageText: () => string }, "pageText");
    const names = async () => (await s.uiTemplates()).templates.map((t) => t.name);
    expect(await names()).toEqual(["t"]);
    const once = judged.mock.calls.length;
    expect(await names()).toEqual(["t"]);
    expect([once, judged.mock.calls.length]).toEqual([2, 2]); // its title and its text
    put("t.md", template({}, "[keys](../security/rotate-db-credentials.md)\n"));
    expect(await names()).toEqual([]);
    // The page it named becomes a team's: a new load judges the same text again.
    put("t.md", template({}, "[ship](../runbooks/deploy-production.md)\n"));
    expect(await names()).toEqual(["t"]);
    writeFileSync(join(acme.root, "knowledge/runbooks/deploy-production.md"), page({ id: "rb-deploy-prod", type: "runbook", title: "Deploy to production", owner_team: "platform", acl: "platform" }));
    (s as unknown as { invalidate: () => void }).invalidate(); // as serve's watcher does
    expect(await names()).toEqual([]);
  });

  it("aren't given to someone the repository's policy doesn't let list pages", async () => {
    put("incident-review.md", REVIEW);
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\npolicy:\n  tools:\n    list: { teams: [security] }\n`);
    const as = (teams: string[]) => new KnowledgeService(acme.root, fixedIdentity({ mode: "github", login: "nina", teams: new Set(teams), repoAccess: true, canWrite: false }), () => NOW).uiTemplates();
    await expect(as(["platform"])).rejects.toMatchObject({ code: "forbidden" });
    expect((await as(["security"])).templates).toHaveLength(1);
  });

  it("are never an agent's: not listed, found or read, and a page of the same name is its own", async () => {
    put("incident-review.md", REVIEW.replace("What happened", "Zanzibar happened"));
    const s = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    expect(JSON.stringify([await s.list({}), await s.search({ query: "zanzibar" }), await s.stale({})])).not.toMatch(/incident-review|Zanzibar/);
    await expect(s.read({ id: "incident-review" })).rejects.toMatchObject({ code: "not_found" });
  });
});
