import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService } from "../src/core/service.js";
import { copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// ui_folder: a folder's page in the app: its index, its folders and its pages with their descriptions.
// What it may show, and how it taints, over generated pages: finding-work.property.test.ts.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const ON_SECURITY: Identity = { ...LOCAL_IDENTITY, teams: new Set(["security"]) };
function repo(files: Record<string, string>) {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), text);
  }
  return acme.root;
}
const service = (root: string, who: Identity = LOCAL_IDENTITY) => {
  const s = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  cleanups.push(() => s.close());
  return s;
};
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const idsOf = (r: { pages: { id: string }[] }) => r.pages.map((p) => p.id);
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));

/** A folder of its own: an index, a subfolder, a security page, and one whose description names it. */
const HANDBOOK = {
  "knowledge/handbook/index.md": page({ id: "hb", title: "Handbook" }, "# Handbook\n\nStart here.\n"),
  "knowledge/handbook/b.md": page({ id: "hb-b", title: "Beta", description: "The second one" }),
  "knowledge/handbook/a.md": page({ id: "hb-a", title: "Alpha" }),
  "knowledge/handbook/names.md": page({ id: "hb-names", title: "Names", description: "After [the keys](keys.md)" }),
  "knowledge/handbook/keys.md": page({ id: "hb-keys", title: "Keys", acl: "security", owner_team: "security", description: "Where the keys are" }),
  "knowledge/handbook/more/deep.md": page({ id: "hb-deep", title: "Deep" }),
  "knowledge/handbook/vault/one.md": page({ id: "hb-vault", title: "Vault", acl: "security", owner_team: "security" }),
};

describe("ui_folder", () => {
  it("gives a folder's index, its folders, and its pages by title with their descriptions", async () => {
    const r = await service(repo(HANDBOOK)).uiFolder({ path: "handbook" });
    expect(r).toMatchObject({ path: "handbook", index: { id: "hb", title: "Handbook" }, dirs: ["handbook/more"], total: 3, others: 0 });
    expect(r.pages.map((p) => [p.title, p.description])).toEqual([["Alpha", undefined], ["Beta", "The second one"], ["Names", "After [restricted page]"]]);
    expect(r.pages[0]).not.toHaveProperty("description");
  });

  it("reads the root without a path, and a path with slashes around it as ui_tree does", async () => {
    const s = service(repo(HANDBOOK));
    expect(await s.uiFolder()).toMatchObject({ path: ".", index: { id: "index" }, dirs: expect.arrayContaining(["handbook", "runbooks"]) });
    expect(await s.uiFolder({ path: "/handbook/" })).toEqual(await s.uiFolder({ path: "handbook" }));
    expect(await refusal(s.uiFolder({ path: "../.." }))).toMatchObject({ code: "invalid" });
  });

  it("opens a folder with its README.md where it has no index.md, as `list` and ui_tree do; with both, the README is a page", async () => {
    const readme = { "knowledge/ops/README.md": page({ id: "ops", title: "Ops" }), "knowledge/ops/a.md": page({ id: "ops-a", title: "A" }) };
    const both = { ...readme, "knowledge/ops/index.md": page({ id: "ops-map", title: "Map" }) };
    const asked = async (root: string) => {
      const s = service(root);
      return Promise.all([s.uiFolder({ path: "ops" }), s.uiTree({ path: "ops" }), s.list({ path: "ops" }) as ReturnType<KnowledgeService["uiTree"]>]).then((all) => all.map((r) => [r.index?.id, idsOf(r)]));
    };
    expect(await asked(repo(readme))).toEqual(Array(3).fill(["ops", ["ops-a"]]));
    expect((await asked(repo(both))).map(([index, pages]) => [index, [...pages!].sort()])).toEqual(Array(3).fill(["ops-map", ["ops", "ops-a"]]));
    // An index.md the reader can't see reads as one that isn't there.
    const hidden = { ...readme, "knowledge/ops/index.md": page({ id: "ops-map", title: "Map", acl: "security", owner_team: "security" }) };
    expect(await asked(repo(hidden))).toEqual(await asked(repo(readme)));
  });

  it("without `all`, counts what names or is a team's, and taints nothing; with it, gives them and taints", async () => {
    const root = repo(HANDBOOK);
    const s = service(root, ON_SECURITY);
    const r = await s.uiFolder({ path: "handbook" });
    expect(idsOf(r)).toEqual(["hb-a", "hb-b"]);
    // The security page, the one whose description names it, and the folder of security pages.
    expect(r).toMatchObject({ total: 2, others: 3, dirs: ["handbook/more"] });
    expect(taintOf(s)).toEqual([]);

    const all = await s.uiFolder({ path: "handbook", all: true });
    expect(idsOf(all)).toEqual(["hb-a", "hb-b", "hb-keys", "hb-names"]);
    expect(all).toMatchObject({ others: 0, dirs: ["handbook/more", "handbook/vault"] });
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("taints with a team only a description given names", async () => {
    const files: Record<string, string> = { ...HANDBOOK };
    delete files["knowledge/handbook/keys.md"];
    delete files["knowledge/handbook/vault/one.md"];
    files["knowledge/handbook/names.md"] = page({ id: "hb-names", title: "Names", description: "After [the keys](../security/rotate-db-credentials.md)" });
    const s = service(repo(files), ON_SECURITY);
    expect(await s.uiFolder({ path: "handbook" })).toMatchObject({ others: 1 });
    expect(taintOf(s)).toEqual([]);
    expect((await s.uiFolder({ path: "handbook", all: true })).pages.map((p) => p.description)).toContain("After [the keys](../security/rotate-db-credentials.md)");
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("gives a team's own index to that team, with the pages of its audience", async () => {
    const s = service(repo({}), ON_SECURITY);
    const r = await s.uiFolder({ path: "security" });
    expect(r.index).toMatchObject({ id: "pol-secrets" });
    expect(r.pages.length).toBeGreaterThan(0);
    expect(r.others).toBe(0);
    expect(taintOf(s)).toEqual(["security"]);
    // With no other page of theirs in the folder, its index alone taints.
    const alone = service(repo({ "knowledge/vaults/index.md": page({ id: "vaults", acl: "security", owner_team: "security" }), "knowledge/vaults/a.md": page({ id: "va" }) }), ON_SECURITY);
    expect(await alone.uiFolder({ path: "vaults" })).toMatchObject({ index: { id: "vaults" }, pages: [{ id: "va" }], others: 0 });
    expect(taintOf(alone)).toEqual(["security"]);
  });

  it("sorts by the title shown, so the order tells nothing of a hidden page's name", async () => {
    const root = repo({
      "knowledge/sorted/a.md": page({ id: "s-a", title: "Beta [aa](../security/rotate-db-credentials.md)" }),
      "knowledge/sorted/b.md": page({ id: "s-b", title: "Beta [bb]" }),
    });
    expect((await service(root).uiFolder({ path: "sorted" })).pages.map((p) => p.title)).toEqual(["Beta [bb]", "Beta [restricted page]"]);
  });

  it("answers for a folder of hidden pages exactly as for one that never was", async () => {
    const root = repo(HANDBOOK);
    const hidden = await refusal(service(root).uiFolder({ path: "handbook/vault" }));
    expect(hidden).toEqual({ code: "not_found", message: "no directory `handbook/vault`" });
    rmSync(join(root, "knowledge/handbook/vault"), { recursive: true });
    expect(await refusal(service(root).uiFolder({ path: "handbook/vault" }))).toEqual(hidden);
    expect(await refusal(service(root).uiFolder({ path: "never-was" }))).toEqual({ code: "not_found", message: "no directory `never-was`" });
  });

  it("gives `limit` pages of how many, tainting with those given alone", async () => {
    const many = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`knowledge/lots/p${String(i).padStart(3, "0")}.md`, page({ id: `lot-${i}`, title: `P ${String(i).padStart(3, "0")}`, ...(i === 204 ? { acl: "security", owner_team: "security" } : {}) })]));
    const s = service(repo(many), ON_SECURITY);
    const r = await s.uiFolder({ path: "lots", all: true });
    expect([r.pages.length, r.total, r.pages[0]!.title]).toEqual([200, 205, "P 000"]);
    expect(taintOf(s)).toEqual([]);
    expect((await s.uiFolder({ path: "lots", all: true, limit: 1000 })).pages).toHaveLength(205);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("leaves the descriptions out for someone the policy lets list and not read", async () => {
    const root = repo(HANDBOOK);
    const config = join(root, ".knowledge/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\npolicy:\n  tools:\n    read:\n      teams: [platform]\n`);
    const r = await service(root).uiFolder({ path: "handbook" });
    expect(r.total).toBe(3);
    expect(JSON.stringify(r)).not.toContain("The second one");
  });
});
