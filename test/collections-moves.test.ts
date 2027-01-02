import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acmeWithIncidents, type Declared, INCIDENTS, reader, taintOf, toolsFor } from "./collections-fixture.js";
import { page } from "./helpers.js";

// A page, or a folder, that a move takes out of a collection: the page keeps its fields, and what nothing shows any more is said.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));
async function tools({ github = true, teams = ["devex"], policy, ...o }: Parameters<typeof acmeWithIncidents>[0] & { teams?: string[]; policy?: string } = {}) {
  const w = acmeWithIncidents({ github, ...o });
  const config = join(w.root, ".knowledge/config.yaml");
  if (policy) writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\npolicy:\n${policy}`);
  const t = await toolsFor(w.root, reader("dana", teams, github ? "github" : "local"));
  cleanups.push(t.close, w.cleanup);
  return { ...t, root: w.root };
}
const MOVE = { id: "in-queue-stuck", reason: "why", move_to: "onboarding/queue.md" };
const ALL = ["severity", "started", "services", "minutes", "reviewed", "cause"];
const pr = (t: Awaited<ReturnType<typeof tools>>) => t.gh!.requests.filter((q) => q.method === "POST" && q.path.endsWith("/pulls")).at(-1)!.body as { body: string };

describe("a page moved out of its collection", () => {
  it("keeps its fields, and the answer and the pull request name those that nothing shows there", async () => {
    const t = await tools();
    const { data } = await t.call("propose_edit", MOVE);
    expect(data).toMatchObject({ moved: { to: "knowledge/onboarding/queue.md" }, fields_unshown: ALL, note: expect.stringMatching(/^Nothing shows the fields in `fields_unshown` where the page is now/) });
    const was = readFileSync(join(t.root, "knowledge/incidents/queue-stuck.md"), "utf8");
    expect(t.gh!.file("knowledge/onboarding/queue.md", data.branch)).toBe(was);
    expect(pr(t).body).toContain(`**Fields that may not be shown there:** ${ALL.join(", ")}. The page keeps them; a page's fields are shown only in a collection that has them.`);
    expect(pr(t).body).not.toContain("sev1");
  });

  it("says so in a folder too, where it's done at once", async () => {
    const t = await tools({ github: false });
    expect((await t.call("propose_edit", MOVE)).data).toMatchObject({ applied: true, fields_unshown: ALL });
    expect(readFileSync(join(t.root, "knowledge/onboarding/queue.md"), "utf8")).toContain("  severity: sev1\n");
    expect((await t.call("ui_page", { id: MOVE.id })).data).not.toHaveProperty("fields");
  });

  it("names only those the collection it goes to hasn't, and says nothing where it has them all, or the page says none", async () => {
    const other: Declared = { folder: "onboarding", fields: { severity: INCIDENTS.fields.severity!, started: { type: "date" } } };
    const t = await tools({ collections: [INCIDENTS, other] });
    expect((await t.call("propose_edit", MOVE)).data.fields_unshown).toEqual(["services", "minutes", "reviewed", "cause"]);
    for (const args of [{ ...MOVE, move_to: "incidents/2026/queue.md" }, { ...MOVE, id: "in-unsorted" }]) {
      const { data } = await t.call("propose_edit", args);
      expect(data).toHaveProperty("moved");
      expect(data).not.toHaveProperty("fields_unshown");
      expect(data).not.toHaveProperty("note");
    }
  });
});

describe("a page moved into a collection its mover isn't told of", () => {
  it("is answered as one moved into a folder that's none", async () => {
    const vault: Declared = { ...INCIDENTS, folder: "vault" };
    const files = { "knowledge/vault/a.md": page({ id: "va", acl: "security", owner_team: "devex" }) };
    const said = async (collections: Declared[]) => (await (await tools({ files, collections })).call("propose_edit", { ...MOVE, move_to: "vault/queue.md" })).said;
    expect(await said([INCIDENTS, vault])).toBe(await said([INCIDENTS]));
    expect(await said([INCIDENTS, vault])).toContain("fields_unshown");
    // Someone who is told of it isn't told that: it has every one of them.
    const sam = await tools({ files, collections: [INCIDENTS, vault], teams: ["devex", "security"] });
    expect((await sam.call("propose_edit", { ...MOVE, move_to: "vault/queue.md" })).data).not.toHaveProperty("fields_unshown");
    // Which tells of the team's pages; and the pull request, which everyone reads, says what everyone is told.
    expect(taintOf(sam.service)).toEqual(["security"]);
    expect(pr(sam).body).toContain("**Fields that may not be shown there:** severity,");
  });

  it("holds its values to the taint check as one moved into a folder that's none", async () => {
    // Its text hides the drill's words from everyone but security; a value has them in the same link.
    const link = "See [the quokka drill](../security/rotate-db-credentials.md)";
    const files = { "knowledge/vault/a.md": page({ id: "va", acl: "payments", owner_team: "devex" }), "knowledge/incidents/linked.md": page({ id: "in-linked", owner_team: "devex", fields: { cause: link } }, `${link}.\n`) };
    const said = async (collections: Declared[]) => {
      const t = await tools({ files, collections, teams: ["devex", "security"] });
      await t.call("ui_page", { id: "in-linked" });
      return (await t.call("propose_edit", { id: "in-linked", reason: "why", move_to: "vault/linked.md" })).said;
    };
    expect(await said([INCIDENTS, { ...INCIDENTS, folder: "vault" }])).toBe(await said([INCIDENTS]));
    // What it hides from them where it is, it hides there: nothing new is shown.
    expect(await said([INCIDENTS])).toContain("fields_unshown");
  });

  it("takes a value behind the link that hides it, where the page goes into a collection", async () => {
    const link = "See [the quokka drill](../security/rotate-db-credentials.md)";
    const t = await tools({ files: { "knowledge/onboarding/linked.md": page({ id: "onb-linked", owner_team: "devex" }, `${link}.\n`) }, teams: ["devex", "security"] });
    await t.call("ui_page", { id: "onb-linked" });
    const into = { id: "onb-linked", reason: "why", move_to: "incidents/linked.md" };
    expect((await t.call("propose_edit", { ...into, frontmatter: { fields: { cause: "The quokka drill" } } })).data.error).toMatchObject({ code: "forbidden" });
    const { data, said } = await t.call("propose_edit", { ...into, frontmatter: { fields: { cause: link } } });
    expect(data, said).toHaveProperty("pr_url");
  });

  it("tells someone the policy refuses `read` of no field", async () => {
    const t = await tools({ policy: "  tools:\n    read: { teams: [platform] }\n" });
    const { data } = await t.call("propose_edit", MOVE);
    expect(data).toHaveProperty("moved");
    expect(data).not.toHaveProperty("fields_unshown");
  });
});

describe("a folder moved", () => {
  it("that the config names says so, in the preview and in the pull request, and the config is left as it is", async () => {
    const [outer, inner]: Declared[] = [{ folder: "drills", fields: { passed: { type: "checkbox" } } }, { folder: "drills/night", fields: { passed: { type: "checkbox" } } }];
    const drill = (id: string) => page({ id, owner_team: "devex", fields: { passed: true } });
    const t = await tools({ files: { "knowledge/drills/a.md": drill("dr-a"), "knowledge/drills/night/b.md": drill("dr-b") }, collections: [outer!, inner!] });
    const drills = { from: "drills", to: "ops/drills" };
    const { data } = await t.call("ui_move_folder", drills);
    expect(data).toMatchObject({ ready: true, left: { collections: ["drills", "drills/night"], fields: 2 } });
    const moved = await t.call("ui_move_folder", { ...drills, reason: "why", seen: data.seen });
    expect(moved.data, moved.said).toHaveProperty("pr_url");
    expect(pr(t).body).toContain("**Named in `.knowledge/config.yaml`:** `drills`, `drills/night`, under `collections`. Its pages' fields aren't shown until the config names the new folder.");
    expect(t.gh!.file(".knowledge/config.yaml", moved.data.branch)).toBe(readFileSync(join(t.root, ".knowledge/config.yaml"), "utf8"));
  });

  it("out of one it's in counts the pages whose fields nothing shows there", async () => {
    const t = await tools({ files: { "knowledge/incidents/2025/a.md": page({ id: "in-a", owner_team: "devex", fields: { severity: "sev1" } }), "knowledge/incidents/2025/b.md": page({ id: "in-b", owner_team: "devex" }) } });
    const { data } = await t.call("ui_move_folder", { from: "incidents/2025", to: "onboarding/2025" });
    expect(data.left).toMatchObject({ fields: 1 });
    expect(data.left).not.toHaveProperty("collections");
    expect((await t.call("ui_move_folder", { from: "incidents/2025", to: "incidents/old" })).data.left).not.toHaveProperty("fields");
    expect((await t.call("ui_move_folder", { from: "onboarding", to: "start" })).data.left).toEqual({ links: expect.any(Number), templates: { linking: [], starting: [] } });
  });

  it("names a collection that only a team's pages tell of once they're asked for, and then notes the team", async () => {
    const vault: Declared = { folder: "drills", fields: { passed: { type: "checkbox" } } };
    const t = await tools({ files: { "knowledge/drills/a.md": page({ id: "dr-a", acl: "security", owner_team: "devex", fields: { passed: true } }) }, collections: [vault], teams: ["devex", "security"] });
    const drills = { from: "drills", to: "exercises" };
    expect((await t.call("ui_move_folder", drills)).data).toMatchObject({ others: 1, left: { links: 0 } });
    expect((await t.call("ui_move_folder", drills)).data.left).not.toHaveProperty("collections");
    expect(taintOf(t.service)).toEqual([]);
    expect((await t.call("ui_move_folder", { ...drills, all: true })).data.left).toMatchObject({ collections: ["drills"], fields: 1 });
    expect(taintOf(t.service)).toEqual(["security"]);
    expect(existsSync(join(t.root, "knowledge/drills/a.md"))).toBe(true);
  });

  it("into a collection that only a team's pages tell of can be made: that isn't told of until it's asked for", async () => {
    const vault: Declared = { ...INCIDENTS, folder: "vault" };
    const files = { CODEOWNERS: "/knowledge/ @acme/devex\n", "knowledge/vault/a.md": page({ id: "va", acl: "security", owner_team: "devex" }), "knowledge/incidents/2025/a.md": page({ id: "in-a", owner_team: "devex", fields: { severity: "sev1" } }) };
    const t = await tools({ collections: [INCIDENTS, vault], files, teams: ["devex", "security"] });
    const old = { from: "incidents/2025", to: "vault/2025" };
    const { data } = await t.call("ui_move_folder", old);
    expect(data).toMatchObject({ ready: true, reload: false, left: { fields: 1 } });
    expect(taintOf(t.service)).toEqual([]);
    const moved = await t.call("ui_move_folder", { ...old, reason: "why", seen: data.seen });
    expect(moved.data, moved.said).toHaveProperty("pr_url");
    expect((await t.call("ui_move_folder", { ...old, all: true })).data.left).not.toHaveProperty("fields");
    expect(taintOf(t.service)).toEqual(["security"]);
  });
});
