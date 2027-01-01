import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService } from "../src/core/service.js";
import { acmeWithIncidents, addFiles, type Declared, INCIDENTS, reader, refusal, taintOf, toolsFor } from "./collections-fixture.js";
import { fixedIdentity, NOW, page } from "./helpers.js";
import { mirrorPage, serveMirror, writeMirror } from "./mirror-helpers.js";

// A collection's fields to an agent: what `read` and `list` give, and how `propose_edit` and `draft_page` set them. Who is
// told of a collection at all: collections-hidden.property.test.ts. That each filter goes by what's shown: collections-guess.property.test.ts.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const DEVEX: Identity = { ...LOCAL_IDENTITY, login: "dana", teams: new Set(["devex"]), canWrite: true };
const SECURITY: Identity = { ...DEVEX, login: "sam", teams: new Set(["security", "devex"]) };
const incidents = (o?: Parameters<typeof acmeWithIncidents>[0]) => {
  const w = acmeWithIncidents(o);
  cleanups.push(w.cleanup);
  return w.root;
};
const service = (root: string, who: Identity = DEVEX) => {
  const s = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  cleanups.push(() => s.close());
  return s;
};
const github = async (root: string, teams = ["devex"]) => {
  const t = await toolsFor(root, reader("dana", teams));
  cleanups.push(t.close);
  return t;
};
const ids = (r: unknown) => (r as { pages: { id: string }[] }).pages.map((p) => p.id);
const policy = (root: string, lines: string) => writeFileSync(join(root, ".knowledge/config.yaml"), `${readFileSync(join(root, ".knowledge/config.yaml"), "utf8").trimEnd()}\npolicy:\n${lines}`);

describe("read", () => {
  it("gives a page's fields in the collection's order, by their types, and says which don't fit", async () => {
    const s = service(incidents());
    expect(await s.read({ id: "in-queue-stuck" })).toMatchObject({ fields: { severity: "sev1", started: "2026-10-12", services: ["payments", "ledger"], minutes: 95, reviewed: true, cause: "A poison message" } });
    const odd = await s.read({ id: "in-odd" });
    expect(odd).toMatchObject({ fields: { severity: "sev9", started: "last week", services: "payments", minutes: "an hour", reviewed: "maybe", cause: ["a", "b"] }, invalid_fields: ["severity", "started", "services", "minutes", "reviewed", "cause"] });
    // One the collection hasn't is lint's to tell of.
    expect(JSON.stringify(odd)).not.toContain("colour");
  });

  it("adds nothing to a page that says none, to the folder's own index, or outside a collection", async () => {
    const s = service(incidents({ files: { "knowledge/runbooks/x.md": page({ id: "rb-x", type: "runbook", fields: { severity: "sev1" } }), "knowledge/incidents/index.md": page({ id: "incidents", owner_team: "devex", fields: { severity: "sev1" } }) } }));
    for (const id of ["in-unsorted", "incidents", "rb-x", "rb-deploy-prod"]) {
      const r = await s.read({ id, include_stale: true });
      expect(r).toHaveProperty("content");
      expect(r).not.toHaveProperty("fields");
      expect(r).not.toHaveProperty("invalid_fields");
    }
  });

  it("withholds them with the text: of a page that isn't citable, and where the policy keeps such text back", async () => {
    const old = page({ id: "in-old", title: "Old", owner_team: "devex", last_verified: "2026-01-01", fields: { severity: "sev1", cause: "Restart the old primary" } });
    const root = incidents({ files: { "knowledge/incidents/old.md": old } });
    expect(await service(root).read({ id: "in-old" })).not.toHaveProperty("fields");
    expect(await service(root).read({ id: "in-old", include_stale: true })).toMatchObject({ citable: false, fields: { cause: "Restart the old primary" } });
    policy(root, "  include_stale: denied\n");
    expect(JSON.stringify(await service(root).read({ id: "in-old", include_stale: true }))).not.toContain("primary");
  });

  it("redacts a value as it does the page's text, and notes the team it names", async () => {
    const named = "See [the drill](../security/rotate-db-credentials.md)";
    const files = { "knowledge/incidents/named.md": page({ id: "in-named", owner_team: "devex", fields: { cause: named, services: ["web", named], severity: named } }) };
    const root = incidents({ files });
    const s = service(root);
    expect(await s.read({ id: "in-named" })).toMatchObject({ fields: { cause: "See [restricted page]", services: ["web", "See [restricted page]"], severity: "See [restricted page]" }, invalid_fields: ["severity"] });
    expect(taintOf(s)).toEqual([]);
    const sam = service(root, SECURITY);
    expect(await sam.read({ id: "in-named" })).toMatchObject({ fields: { cause: named } });
    expect(taintOf(sam)).toEqual(["security"]);
  });

  it("redacts one that doesn't fit as it's written, before it's made a line: not cut, escaped or closed up first", async () => {
    const hidden = { acl: "security", owner_team: "security" };
    const long = [0, 150, 160, 170, 180, 440, 450, 460, 470, 600].map((n) => ({ note: `${"x ".repeat(n / 2)}[plan](../security/acquisition-of-initech.md)` }));
    const written: unknown[] = [
      ...long,
      { a: "One\nsecurity/acquisition-of-initech.md", b: "two" },
      [["one", { "../security/acquisition-of-initech.md": "two" }]],
      "See security/initech  plan.md there",
      "See security/initech\nnotes.md there",
      ["See security/initech  plan.md there", { a: "b" }],
    ];
    const files = {
      "knowledge/security/acquisition-of-initech.md": page({ id: "sec-one", ...hidden }),
      "knowledge/security/initech  plan.md": page({ id: "sec-two", ...hidden }),
      "knowledge/security/initech notes.md": page({ id: "sec-three", ...hidden }),
      ...Object.fromEntries(written.map((minutes, i) => [`knowledge/incidents/bad-${i}.md`, page({ id: `in-bad-${i}`, owner_team: "devex", fields: { minutes } })])),
    };
    const root = incidents({ files });
    const [s, sam] = [service(root), service(root, SECURITY)];
    for (const i of written.keys()) {
      const said = await s.read({ id: `in-bad-${i}` });
      expect(said, String(i)).toHaveProperty("invalid_fields", ["minutes"]);
      expect(JSON.stringify(said), String(i)).not.toMatch(/acqui|initech/);
      // Whoever may see it is shown it all, or that there's something.
      expect(JSON.stringify(await sam.read({ id: `in-bad-${i}` })), String(i)).toMatch(/initech(?:\.md| {1,2}(?:plan|notes)\.md)|"minutes":"…"/);
    }
    expect(await s.read({ id: "in-bad-0" })).toMatchObject({ fields: { minutes: "{ note: [restricted page] }" } });
    expect(taintOf(sam)).toEqual(["security"]);
  });

  it("redacts one that names a wiki page they can't see, by the letters of its address alone too", async () => {
    const root = incidents({ files: { "knowledge/incidents/wiki.md": page({ id: "in-wiki", owner_team: "devex", fields: { cause: "wikiacmeexampledisplaysecoldvault", services: ["payments"] } }) } });
    await writeMirror(root, { SEC: [mirrorPage("SEC", "7", "Old vault", "x", { acl: "security", url: "https://wiki.acme.example/display/SEC/Old+vault" })] });
    serveMirror(root);
    expect(await service(root).read({ id: "in-wiki" })).toMatchObject({ fields: { cause: "[restricted page]", services: ["payments"] } });
    const sam = service(root, SECURITY);
    expect(await sam.read({ id: "in-wiki" })).toMatchObject({ fields: { cause: "wikiacmeexampledisplaysecoldvault" } });
    expect(taintOf(sam)).toEqual(["security"]);
  });

  it("gives an option as the config has it, the same whether or not a wiki page they can't see has those letters for its address", async () => {
    const letters = "wikiacmeexampledisplaysecoldvault";
    const area: Declared = { folder: "incidents", fields: { area: { type: "select", options: [letters, "web"] } } };
    const said = async (served: boolean) => {
      const root = incidents({ collections: [area], files: { "knowledge/incidents/wiki.md": page({ id: "in-wiki", owner_team: "devex", fields: { area: letters } }) } });
      await writeMirror(root, { SEC: [mirrorPage("SEC", "7", "Old vault", "x", { acl: "security", url: "https://wiki.acme.example/display/SEC/Old+vault" })] });
      serveMirror(root, served);
      const s = service(root);
      const [read, listed, caps] = [await s.read({ id: "in-wiki" }), await s.list({ fields: { area: letters } }), await s.uiCapabilities()];
      return JSON.stringify([read, listed, (caps as { collections: unknown }).collections]).replace(/"(?:commit|content_sha256)":"[^"]*"/g, "");
    };
    expect(await said(true)).toBe(await said(false));
    expect(await said(true)).toContain(`"fields":{"area":"${letters}"}`);
    // To change too: refused, it would say that there's such a page.
    const at = async (served: boolean) => {
      const root = incidents({ github: true, collections: [area], files: { "knowledge/incidents/wiki.md": page({ id: "in-wiki", owner_team: "devex", fields: { area: letters, colour: "red" } }) } });
      await writeMirror(root, { SEC: [mirrorPage("SEC", "7", "Old vault", "x", { acl: "security", url: "https://wiki.acme.example/display/SEC/Old+vault" })] });
      serveMirror(root, served);
      const t = await github(root);
      const whole = readFileSync(join(root, "knowledge/incidents/wiki.md"), "utf8");
      await t.call("read", { id: "in-wiki" });
      const said = [];
      for (const more of [{ frontmatter: { fields: { area: "web" } } }, { frontmatter: { fields: { area: null } } }, { content: whole.replace(letters, "web") }, { content: whole.replace("It is", "It was").concat("More.\n") }]) said.push((await t.call("propose_edit", { id: "in-wiki", reason: "why", ...more })).said);
      return said;
    };
    const served = await at(true);
    for (const s of served) expect(s).toContain("pr_url");
    expect(served).toEqual(await at(false));
  });

  it("gives a value that's more than texts on a line, as YAML would have it, or says that there is one", async () => {
    const odd = { a: "one", b: ["two", 3, ""], c: { d: true } };
    const files = { "knowledge/incidents/odd-2.md": page({ id: "in-odd-2", owner_team: "devex", fields: { minutes: odd, cause: { a: "x".repeat(600) }, services: ["web", ["db"]] } }) };
    expect(await service(incidents({ files })).read({ id: "in-odd-2" })).toMatchObject({ fields: { minutes: "{ a: one, b: [two, 3, ], c: { d: true } }", cause: "…", services: "[web, [db]]" } });
  });
});

describe("list with fields", () => {
  it("gives every page with those values, sorted as the collection is, each with its fields", async () => {
    const s = service(incidents());
    const r = await s.list({ fields: { severity: "sev1" } });
    expect(r).toMatchObject({ fields: { severity: "sev1" }, pages: [{ id: "in-queue-stuck", fields: { started: "2026-10-12" } }, { id: "in-db-failover", fields: { minutes: 7.5 } }] });
    expect(r).not.toHaveProperty("dirs");
  });

  it.each<[Record<string, unknown>, string[]]>([
    [{ services: "payments" }, ["in-queue-stuck"]],
    [{ services: ["ledger", "payments"] }, ["in-queue-stuck"]],
    [{ services: ["ledger", "web"] }, []],
    [{ minutes: 95 }, ["in-queue-stuck"]],
    [{ minutes: "7.50" }, ["in-db-failover"]],
    [{ reviewed: false }, ["in-slow-login"]],
    [{ started: "2026-09-02" }, ["in-slow-login"]],
    [{ cause: "A poison message" }, ["in-queue-stuck"]],
    [{ cause: "a poison message" }, []],
    [{ severity: "sev1", reviewed: true }, ["in-queue-stuck"]],
    [{ cause: "a, b" }, []], // one that doesn't fit is no value
    [{ cause: "a" }, []],
  ])("%o", async (fields, want) => expect(ids(await service(incidents()).list({ fields }))).toEqual(want));

  it("names a page that matches and can't be cited after the rest, with no value of it", async () => {
    const old = (n: number, started: string) => page({ id: `in-old-${n}`, title: `Old ${n}`, owner_team: "devex", last_verified: "2026-01-01", fields: { severity: "sev1", started } });
    const root = incidents({ files: { "knowledge/incidents/old-2.md": old(2, "2027-01-01"), "knowledge/incidents/old-1.md": old(1, "2020-01-01") } });
    const r = (await service(root).list({ fields: { severity: "sev1" } })) as { pages: { id: string; citable: boolean; fields?: object }[] };
    expect(r.pages.map((p) => [p.id, p.citable, Boolean(p.fields)])).toEqual([["in-queue-stuck", true, true], ["in-db-failover", true, true], ["in-old-1", false, false], ["in-old-2", false, false]]);
  });

  it("goes under `path` and by `type`, over every collection that has all the fields", async () => {
    const tiers: Declared = { folder: "services", fields: { tier: { type: "select", options: [1, 2] }, severity: { type: "text" } } };
    const files = {
      "knowledge/services/payments/index.md": page({ id: "svc-pay", type: "service", owner_team: "payments", fields: { tier: 1, severity: "sev1" } }),
      "knowledge/incidents/2025/a.md": page({ id: "in-2025", type: "guide", owner_team: "devex", fields: { severity: "sev1" } }),
    };
    const s = service(incidents({ files, collections: [INCIDENTS, tiers] }));
    // Where Docsworth keeps a service: the index page of a folder of its own.
    expect(ids(await s.list({ fields: { tier: 1 } }))).toEqual(["svc-pay"]);
    expect(ids(await s.list({ fields: { tier: "1" } }))).toEqual(["svc-pay"]);
    expect(ids(await s.list({ fields: { severity: "sev1" } }))).toEqual(["in-queue-stuck", "in-db-failover", "in-2025", "svc-pay"]);
    expect(ids(await s.list({ fields: { severity: "sev1" }, type: "service" }))).toEqual(["svc-pay"]);
    expect(await s.list({ path: "/incidents/2025/", fields: { severity: "sev1" } })).toMatchObject({ path: "incidents/2025", pages: [{ id: "in-2025" }] });
  });

  it("refuses a field there isn't, saying which there are, and a value that couldn't be one", async () => {
    const s = service(incidents());
    expect(await refusal(s.list({ fields: { colour: "red" } }))).toEqual({ code: "invalid", message: "no collection you can see has a field `colour`: `incidents` has `severity`, `started`, `services`, `minutes`, `reviewed`, `cause`" });
    expect(await refusal(s.list({ path: "runbooks", fields: { severity: "sev1" } }))).toEqual({ code: "invalid", message: "no collection you can see in `runbooks` has a field `severity`" });
    expect((await refusal(s.list({ fields: { severity: "SEV1" } }))).message).toBe("`fields.severity` must be one of `sev1`, `sev2`, `sev3`");
    expect(await refusal(s.list({ path: "nowhere", fields: { severity: "sev1" } }))).toEqual(await refusal(s.list({ path: "nowhere" })));
    // With no field named, it's the list it was.
    expect(await s.list({ path: "runbooks", fields: {} })).toEqual(await s.list({ path: "runbooks" }));
  });

  it("notes the team of each page it names, and that a collection is there where only a team's pages say so", async () => {
    const root = incidents();
    const s = service(root, SECURITY);
    expect(ids(await s.list({ fields: { severity: "sev1" } }))).toEqual(["in-queue-stuck", "in-db-failover"]);
    expect(taintOf(s)).toEqual([]);
    expect(ids(await s.list({ fields: { severity: "sev2" } }))).toEqual(["in-leaked-key"]);
    expect(taintOf(s)).toEqual(["security"]);

    const vault: Declared = { folder: "security", fields: { rotated: { type: "date" } } };
    for (const ask of [{ rotated: "2020-01-01" }, { colour: "red" }]) {
      const sam = service(incidents({ collections: [vault] }), SECURITY);
      await sam.list({ fields: ask }).catch(() => {});
      expect(taintOf(sam), JSON.stringify(ask)).toEqual(["security"]);
    }
  });

  it("tells whoever the policy refuses `read` of no collection", async () => {
    const root = incidents();
    policy(root, "  tools:\n    read: { teams: [platform] }\n");
    expect(await refusal(service(root).list({ fields: { severity: "sev1" } }))).toEqual({ code: "invalid", message: "no collection you can see has a field `severity`" });
  });
});

describe("propose_edit with frontmatter.fields", () => {
  const E = { id: "in-queue-stuck", reason: "why" };

  it("opens a pull request that changes those values alone, and names the fields, never a value", async () => {
    const root = incidents({ github: true });
    const t = await github(root);
    const r = await t.call("propose_edit", { ...E, frontmatter: { fields: { severity: "sev2", minutes: 120, cause: null, reviewed: true } } });
    expect(r.error, r.said).toBe(false);
    const path = "knowledge/incidents/queue-stuck.md";
    const before = readFileSync(join(root, path), "utf8");
    const after = t.gh!.file(path, r.data.branch)!;
    const [a, b] = [before.split("\n"), after.split("\n")];
    expect([a.filter((l) => !b.includes(l)), b.filter((l) => !a.includes(l))]).toEqual([["  severity: sev1", "  minutes: 95", "  cause: A poison message"], ["  severity: sev2", "  minutes: 120"]]);
    const { body } = t.gh!.requests.find((q) => q.method === "POST" && q.path.endsWith("/pulls"))!.body as { body: string };
    expect(body).toContain("**Fields changed:** fields.cause, fields.minutes, fields.severity\n");
    expect(body).not.toMatch(/sev2|120|poison/);
  });

  it("asks who's asking only for `fields`: any other is judged first, as it was", async () => {
    const nobody = { get: () => Promise.reject(new Error("GitHub can't say")) } as unknown as ReturnType<typeof fixedIdentity>;
    const s = new KnowledgeService(incidents(), nobody, () => NOW);
    cleanups.push(() => s.close());
    expect((await refusal(s.proposeEdit({ ...E, frontmatter: { title: "x".repeat(201) } }))).message).toMatch(/`title` must be one line/);
    expect((await refusal(s.proposeEdit({ ...E, frontmatter: { fields: { severity: "sev1" } } }))).message).toBe("GitHub can't say");
  });

  it("goes with a change to the text, and into the caller's own open pull request", async () => {
    const root = incidents({ github: true });
    const t = await github(root);
    const first = await t.call("propose_edit", { ...E, append: "More.", frontmatter: { fields: { severity: "sev2" } } });
    await t.call("propose_edit", { ...E, pr_number: first.data.pr_number, frontmatter: { fields: { severity: "sev3" } } });
    const after = t.gh!.file("knowledge/incidents/queue-stuck.md", first.data.branch)!;
    expect(after).toMatch(/severity: sev3\n[^]*More\.\n$/);
    expect((await t.call("ui_pr_page", { id: E.id, pr_number: first.data.pr_number })).data).toMatchObject({ fields: { severity: "sev3", started: "2026-10-12" } });
  });

  it("refuses what doesn't fit, before anything is written", async () => {
    const t = await github(incidents({ github: true }));
    const said = async (more: object) => ((await t.call("propose_edit", { ...E, ...more })).data as { error: { code: string; message: string } }).error;
    expect(await said({ frontmatter: { fields: { severity: "sev9" } } })).toEqual({ code: "invalid", message: "`fields.severity` must be one of `sev1`, `sev2`, `sev3`" });
    expect((await said({ frontmatter: { fields: { colour: "red" } } })).message).toMatch(/^`incidents` has no field `colour`: its fields are /);
    expect((await said({ frontmatter: { fields: { cause: "See [restricted page]" } } })).message).toMatch(/can't hold `\[restricted page\]`/);
    expect((await said({ frontmatter: { fields: {} } })).message).toMatch(/must be an object of the collection's fields/);
    expect((await said({ id: "rb-deploy-prod", frontmatter: { fields: { severity: "sev1" } } })).message).toMatch(/^`fields` are a collection's, and no collection you can see has that page/);
    expect(t.gh!.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("tells of a collection that only a team's pages say is there, whichever page is asked about, unless one everyone's told of is", async () => {
    const vault: Declared = { folder: "security", fields: { rotated: { type: "date" } } };
    const ask = { id: "rb-deploy-prod", reason: "why", append: "x", frontmatter: { fields: { rotated: "2026-10-01" } } };
    const alone = await github(incidents({ github: true, collections: [vault] }), ["devex", "security"]);
    expect((await alone.call("propose_edit", ask)).data.error.message).toMatch(/^`fields` are a collection's/);
    expect(taintOf(alone.service)).toEqual(["security"]);
    const both = await github(incidents({ github: true, collections: [INCIDENTS, vault] }), ["devex", "security"]);
    expect((await both.call("propose_edit", ask)).data.error.message).toMatch(/^`fields` are a collection's/);
    expect((await both.call("propose_edit", { ...E, frontmatter: { fields: { severity: "sev2" } } })).error).toBe(false);
    expect(taintOf(both.service)).toEqual([]);
    // To someone told of none, whatever they give for it is a key there isn't.
    const none = await github(incidents({ github: true, collections: [vault] }));
    for (const fields of [{ a: 1 }, 5, {}]) expect((await none.call("propose_edit", { ...ask, frontmatter: { fields } })).data.error.message).toBe("`frontmatter` takes only title, type, status, review_every, description, source_of_truth, sources and supersedes");
  });

  it("goes by where a move takes the page", async () => {
    const tiers: Declared = { folder: "onboarding", fields: { level: { type: "number" } } };
    const t = await github(incidents({ github: true, collections: [INCIDENTS, tiers] }));
    const move = { ...E, move_to: "onboarding/queue.md" };
    expect((await t.call("propose_edit", { ...move, frontmatter: { fields: { severity: "sev2" } } })).data.error.message).toMatch(/^`onboarding` has no field `severity`/);
    const r = await t.call("propose_edit", { ...move, frontmatter: { fields: { level: 3 } } });
    expect(t.gh!.file("knowledge/onboarding/queue.md", r.data.branch)).toMatch(/fields:\n {2}severity: sev1\n[^]* {2}level: 3\n/);
  });

  it("refuses to replace a value that names a page the caller can't see, whatever their own pull request says", async () => {
    const named = "See [the drill](../security/rotate-db-credentials.md)";
    const t = await github(incidents({ github: true, files: { "knowledge/incidents/named.md": page({ id: "in-named", owner_team: "devex", fields: { cause: named, services: [named] } }) } }));
    const on = { id: "in-named", reason: "why" };
    for (const fields of [{ cause: "A cable" }, { cause: null }, { services: ["web"] }])
      expect((await t.call("propose_edit", { ...on, frontmatter: { fields } })).data.error.message).toMatch(/^this page's `fields\.(cause|services)` names a page you can't see, so it can't be replaced from your view$/);
    // Nor written over by a whole new file, one the collection hasn't included, which nothing shows.
    for (const fields of [{ cause: named }, { colour: named }]) {
      const whole = await github(incidents({ github: true, files: { "knowledge/incidents/named.md": page({ id: "in-named", owner_team: "devex", fields }) } }));
      await whole.call("read", { id: "in-named" });
      expect((await whole.call("propose_edit", { ...on, content: page({ id: "in-named", owner_team: "devex" }) })).data.error?.message).toMatch(/^this page's frontmatter names pages you can't see/);
    }
    // One too long to be shown is read whole all the same.
    const long = await github(incidents({ github: true, files: { "knowledge/incidents/named.md": page({ id: "in-named", owner_team: "devex", fields: { minutes: { a: named, b: "x".repeat(600) } } }) } }));
    expect((await long.call("ui_page", { id: "in-named" })).data).toMatchObject({ fields: { minutes: "…" }, redacted_fields: ["minutes"] });
    expect((await long.call("propose_edit", { ...on, frontmatter: { fields: { minutes: 5 } } })).data.error.message).toMatch(/names a page you can't see, so it can't be replaced/);
    // One of their own words in their own pull request is theirs to change, a page there or not.
    const mine = await t.call("propose_edit", { ...E, frontmatter: { fields: { cause: named } } });
    expect(mine.error, mine.said).toBe(false);
    expect((await t.call("propose_edit", { ...E, pr_number: mine.data.pr_number, frontmatter: { fields: { cause: "A cable" } } })).error).toBe(false);
  });

  it("keeps words the page hides from others out of a value", async () => {
    const files = { "knowledge/incidents/linked.md": page({ id: "in-linked", owner_team: "devex" }, "See [the quokka drill](../security/rotate-db-credentials.md).\n") };
    const t = await github(incidents({ github: true, files }), ["devex", "security"]);
    await t.call("ui_page", { id: "in-linked" });
    const said = await t.call("propose_edit", { id: "in-linked", reason: "why", frontmatter: { fields: { cause: "The quokka drill" } } });
    expect(said.data.error).toMatchObject({ code: "forbidden", message: expect.stringContaining("words that `in-linked` hides from them") });
    // Nor in one that's too long to be shown.
    const long = `fields:\n  minutes: { a: The quokka drill, b: ${"x".repeat(600)} }\n`;
    const edited = await t.call("propose_edit", { id: "in-linked", reason: "why", edits: [{ old: "review_every: 90d\n", new: `review_every: 90d\n${long}` }] });
    expect(edited.data.error, edited.said).toMatchObject({ code: "forbidden", message: expect.stringContaining("words that `in-linked` hides from them") });
    // Behind the same link they're hidden there too, as they are on the page.
    const linked = await t.call("propose_edit", { id: "in-linked", reason: "why", frontmatter: { fields: { cause: "See [the quokka drill](../security/rotate-db-credentials.md)" } } });
    expect(linked.error, linked.said).toBe(false);
  });

  it("isn't written for everyone by a session told of the collection by a team's pages alone, where a move takes the page there", async () => {
    const vault: Declared = { folder: "security", fields: { rotated: { type: "date" } } };
    const t = await github(incidents({ github: true, collections: [vault], files: { CODEOWNERS: "/knowledge/ @acme/devex\n" } }), ["devex", "security"]);
    const said = await t.call("propose_edit", { id: "in-slow-login", reason: "why", move_to: "security/slow.md", frontmatter: { fields: { rotated: "2026-10-01" } } });
    expect(said.data.error).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
  });

  it("is for a team's page by a session on more teams than its own: the page says that its collection is there", async () => {
    const teams = ["devex", "security", "payments"];
    const vault: Declared = { folder: "vault", fields: { rotated: { type: "date" } } };
    const books: Declared = { ...vault, folder: "books" };
    const files = {
      CODEOWNERS: "/knowledge/ @acme/devex\n",
      "knowledge/vault/a.md": page({ id: "va-a", acl: "security", owner_team: "devex" }),
      "knowledge/vault/b.md": page({ id: "va-b", acl: "payments", owner_team: "devex" }),
      "knowledge/books/a.md": page({ id: "bo-a", acl: "payments", owner_team: "devex" }),
    };
    // One collection apart from the other team's, and one with pages of both.
    for (const [id, acl] of [["bo-a", "payments"], ["va-a", "security"], ["va-b", "payments"]] as const) {
      const t = await github(incidents({ github: true, collections: [vault, books], files }), teams);
      const said = await t.call("propose_edit", { id, reason: "why", frontmatter: { fields: { rotated: "2026-10-01" } } });
      expect(said.data, said.said).toHaveProperty("pr_url");
      expect(taintOf(t.service)).toEqual([acl]);
    }
    // A new page of one team's, beside both.
    const t = await github(incidents({ github: true, collections: [vault, books], files }), teams);
    const drafted = await t.call("draft_page", { type: "guide", title: "The third", owner_team: "devex", dir: "vault", acl: "payments", body: "It turned.\n", reason: "why", fields: { rotated: "2026-10-01" } });
    expect(drafted.data, drafted.said).toHaveProperty("pr_url");
    expect(taintOf(t.service)).toEqual(["payments"]);
  });

  it("in a folder: the change waits, and an agent is given it with the text that waits", async () => {
    const root = incidents();
    const s = service(root);
    expect(await s.proposeEdit({ ...E, frontmatter: { fields: { severity: "sev2", cause: null } } })).toMatchObject({ applied: true, status: "draft" });
    expect(await s.read({ id: E.id })).toMatchObject({ pending: true, citable: true, fields: { severity: "sev1", cause: "A poison message" } });
    expect(await s.read({ id: E.id })).not.toHaveProperty("draft_frontmatter");
    expect(await s.read({ id: E.id, include_stale: true })).toMatchObject({ fields: { severity: "sev1" }, draft_frontmatter: { fields: { severity: "sev2", cause: null } } });
    // Agents go on finding it by what was verified.
    expect(ids(await s.list({ fields: { severity: "sev1" } }))).toContain(E.id);
    expect(ids(await s.list({ fields: { severity: "sev2" } }))).toEqual([]);
  });
});

describe("draft_page with fields", () => {
  const D = { type: "guide" as const, title: "The queue stuck again", owner_team: "devex", dir: "incidents", body: "It did.\n", reason: "why" };

  it("writes them on the new page", async () => {
    const t = await github(incidents({ github: true }));
    const r = await t.call("draft_page", { ...D, fields: { severity: "sev1", services: ["payments"], started: "2026-11-01" } });
    expect(t.gh!.file(r.data.path, r.data.branch)).toMatch(/review_every: 90d\nfields:\n {2}severity: sev1\n {2}started: 2026-11-01\n {2}services: \[payments\]\n---\n/);
    expect((await t.call("draft_page", { ...D, dir: "knowledge/incidents/2026", fields: { severity: "sev1" } })).error).toBe(false);
  });

  it("refuses what doesn't fit, and any outside a collection", async () => {
    const s = service(incidents());
    expect((await refusal(s.draftPage({ ...D, fields: { severity: "sev9" } }))).message).toBe("`fields.severity` must be one of `sev1`, `sev2`, `sev3`");
    expect((await refusal(s.draftPage({ ...D, dir: "guides", fields: { severity: "sev1" } }))).message).toMatch(/no collection you can see has that page/);
    expect((await refusal(s.draftPage({ ...D, dir: "../x", fields: { severity: "sev1" } }))).message).toMatch(/`dir` must be a relative path/);
    expect(await s.draftPage({ ...D, fields: {} })).toMatchObject({ applied: true });
  });

  it("names the page as one the folder doesn't open with, and says when they're too much", async () => {
    const s = service(incidents());
    expect(await s.draftPage({ ...D, title: "Readme", fields: { severity: "sev1" } })).toMatchObject({ path: "knowledge/incidents/readme-2.md" });
    const long: Declared = { folder: "guides", fields: { a: { type: "list" }, b: { type: "list" } } };
    const entries = Array.from({ length: 50 }, (_, i) => `${i} ${"x".repeat(190)}`);
    expect(await refusal(service(incidents({ collections: [long], files: { "knowledge/guides/a.md": page({ id: "gd-a", owner_team: "devex" }) } })).draftPage({ ...D, dir: "guides", fields: { a: entries, b: entries } }))).toEqual({ code: "invalid", message: "the page would not lint: frontmatter is over 16 KB" });
  });

  it("puts a service in its own folder's collection", async () => {
    const root = incidents({ collections: [{ folder: "services", fields: { tier: { type: "select", options: ["1", "2"] } } }] });
    const { path } = await service(root, { ...DEVEX, teams: new Set(["payments"]) }).draftPage({ type: "service", title: "Refunds", owner_team: "payments", body: "It refunds.\n", reason: "why", fields: { tier: 1 } });
    expect(readFileSync(join(root, path), "utf8")).toContain('fields:\n  tier: "1"\n');
  });

  it("isn't out of names where the pages are read again while GitHub is asked for those in use", async () => {
    const root = incidents({ github: true });
    const t = await github(root);
    const { requests } = t.gh!;
    let read = 0;
    const push = requests.push.bind(requests);
    requests.push = (...asked) => {
      // As another call does: the same collection is another object then.
      if (asked.some((q) => q.path.includes("/git/trees/")) && !read++) (addFiles(root, { "knowledge/incidents/new.md": page({ id: "in-new", owner_team: "devex" }) }), t.service.reload());
      return push(...asked);
    };
    expect((await t.call("draft_page", { ...D, fields: { severity: "sev1" } })).data).toHaveProperty("pr_url");
    expect(read).toBeGreaterThan(0);
    expect((await t.call("list", { path: "incidents" })).said).toContain("in-new");
  });

  it("names it as one of that collection's, not one that a collection inside it opens with", async () => {
    const tiers = (folder: string): Declared => ({ folder, fields: { tier: { type: "select", options: ["1", "2"] } } });
    const files = { "knowledge/services/refunds/notes.md": page({ id: "refund-notes", owner_team: "payments" }) };
    const root = incidents({ collections: [tiers("services"), tiers("services/refunds")], files });
    const { path } = await service(root, { ...DEVEX, teams: new Set(["payments"]) }).draftPage({ type: "service", title: "Refunds", owner_team: "payments", body: "It refunds.\n", reason: "why", fields: { tier: 1 } });
    expect(path).toBe("knowledge/services/refunds-2/index.md");
  });

  it("isn't written for everyone by a session told of the collection by a team's pages alone", async () => {
    const s = service(incidents({ collections: [{ folder: "security", fields: { rotated: { type: "date" } } }] }), SECURITY);
    const secret = { ...D, owner_team: "security", dir: "security", fields: { rotated: "2026-10-01" } };
    expect((await refusal(s.draftPage(secret))).message).toMatch(/this session read pages restricted to @acme\/security/);
    expect(await s.draftPage({ ...secret, acl: "security" })).toMatchObject({ applied: true });
  });
});
