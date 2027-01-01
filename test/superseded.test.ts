import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { canSee, type Identity } from "../src/core/acl.js";
import { lintRepo } from "../src/core/lint.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { SUPERSEDED_NOTE, WITHHELD_NOTE } from "../src/core/mcp/text.js";
import { loadRepo } from "../src/core/repo.js";
import { replacedBy } from "../src/core/superseded.js";
import { KnowledgeService } from "../src/core/service.js";
import { COPIES_DIR } from "../src/core/verified-copies.js";
import { rng } from "./acl-oracle.js";
import { fixedIdentity, INDEX, makeRepo, NOW, page } from "./helpers.js";

// A page that another one replaces (`supersedes`, read from the replaced page's side): what lint
// says of it, what agents are told, and that nobody is told of a replacement they can't see.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const OLD = "knowledge/old.md";
const NEW = "knowledge/new.md";
const old = (fm: Record<string, unknown> = {}) => page({ id: "old", title: "Deploy with Jenkins", ...fm }, "Deploy from the Jenkins job.\n");
const next = (fm: Record<string, unknown> = {}) => page({ id: "new", title: "Deploy with Argo", supersedes: ["old"], ...fm }, "Deploy from the Argo canary.\n");

const LOCAL: Identity = { mode: "local", login: "ana", teams: new Set(), repoAccess: true, canWrite: true };
const SECURITY: Identity = { ...LOCAL, login: "sam", teams: new Set(["security"]) };

function repoOf(files: Record<string, string>) {
  const repo = makeRepo({ ...INDEX, ...files });
  cleanups.push(repo.cleanup);
  return repo;
}
function open(root: string, who: Identity = LOCAL) {
  const service = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  cleanups.push(() => service.close());
  return service;
}
const serve = (files: Record<string, string>, who: Identity = LOCAL) => open(repoOf(files).root, who);
/** `service`'s tools as an agent calls them, over a transport. */
async function agent(service: KnowledgeService) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service).connect(serverSide);
  const client = new Client({ name: "superseded-test", version: "0" });
  await client.connect(clientSide);
  cleanups.push(() => void client.close());
  return async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })).structuredContent as Record<string, unknown>;
}
type Row = { id: string; superseded_by?: string[] };
const rows = (xs: unknown) => Object.fromEntries((xs as Row[]).map((r) => [r.id, r.superseded_by]));

describe("lint: a replaced page that's still canonical", () => {
  const said = (files: Record<string, string>) => lintRepo(repoOf(files), NOW).diagnostics.filter((d) => d.rule === "superseded-canonical");

  it("warns at the old page, naming the one that replaces it and the two ways to settle it", () => {
    expect(said({ [OLD]: old(), [NEW]: next() })).toEqual([
      {
        path: OLD,
        severity: "warning",
        rule: "superseded-canonical",
        message: "replaced by `new` but still canonical, so agents can cite both: set `status: deprecated`, or take `old` out of the `supersedes` that lists it",
      },
    ]);
  });

  it("names every page that replaces it, in one warning", () => {
    const found = said({ [OLD]: old(), [NEW]: next(), "knowledge/other.md": next({ id: "other" }) });
    expect(found.map((d) => d.message)).toEqual([expect.stringMatching(/^replaced by `new`, `other` but still canonical, /)]);
  });

  it.each([
    ["the old page is deprecated", { [OLD]: old({ status: "deprecated" }), [NEW]: next() }],
    ["the old page is a draft", { [OLD]: old({ status: "draft" }), [NEW]: next() }],
    ["the new page is a draft", { [OLD]: old(), [NEW]: next({ status: "draft" }) }],
    ["the new page is deprecated", { [OLD]: old(), [NEW]: next({ status: "deprecated" }) }],
    ["the page only names itself", { [OLD]: old({ supersedes: ["old"] }) }],
    ["nothing replaces it", { [OLD]: old(), [NEW]: next({ supersedes: [] }) }],
  ])("says nothing when %s", (_, files) => {
    // The premise: the pages loaded, so the silence is about their status.
    expect(loadRepo(repoOf(files).root).byId.has("old")).toBe(true);
    expect(said(files)).toEqual([]);
  });
});

describe("lint: a link to a retired page", () => {
  const RETIRED = { [OLD]: old({ status: "deprecated" }) };
  const said = (files: Record<string, string>) => lintRepo(repoOf({ ...RETIRED, ...files }), NOW).diagnostics.filter((d) => d.rule === "retired-link");
  const linking = (fm: Record<string, unknown> = {}, body = "Payouts deploy [as here](old.md).\n") => page({ id: "payouts", title: "Payouts", ...fm }, body);
  const PAYOUTS = "knowledge/payouts.md";

  it("warns once at the page agents cite, naming what replaced the retired one", () => {
    expect(said({ [PAYOUTS]: linking({}, "[As here](old.md), and [again](./old.md#steps).\n"), [NEW]: next() })).toEqual([
      { path: PAYOUTS, severity: "warning", rule: "retired-link", message: "link to `old.md` leads to a retired page (`old`): link `new`, which replaced it" },
    ]);
    expect(said({ [PAYOUTS]: linking(), [NEW]: next(), "knowledge/other.md": next({ id: "other" }) })[0]!.message).toContain(": link `new` or `other`, which replaced it");
  });

  it("says what to do where no page replaced it", () => {
    expect(said({ [PAYOUTS]: linking() }).map((d) => d.message)).toEqual([
      "link to `old.md` leads to a retired page (`old`): no page says that it replaces it. If this one does, list it in `supersedes`; if not, link another, or take the link out",
    ]);
  });

  it("is a warning, so it fails nothing", () => {
    expect(lintRepo(repoOf({ ...RETIRED, [PAYOUTS]: linking() }), NOW).errors).toBe(0);
  });

  it("warns at a folder's index too, of a page that isn't in that folder", () => {
    const at = "knowledge/services/payouts/index.md";
    const service = linking({ type: "service" }, "It deploys [as here](../../old.md).\n");
    expect(said({ [at]: service }).map((d) => d.path)).toEqual([at]);
  });

  const inOps = { "knowledge/ops/gone.md": page({ id: "gone", title: "Gone", status: "deprecated" }) };
  it.each([
    ["the page isn't retired", { [OLD]: old(), [PAYOUTS]: linking() }],
    ["the page linking it is a draft", { [PAYOUTS]: linking({ status: "draft" }) }],
    ["the page linking it is retired too", { [PAYOUTS]: linking({ status: "deprecated" }) }],
    ["the page linking it replaced it", { [PAYOUTS]: linking({ supersedes: ["old"] }) }],
    ["the page linking it replaced the page that did", { [PAYOUTS]: linking({ supersedes: ["mid"] }), "knowledge/mid.md": page({ id: "mid", title: "Mid", status: "deprecated", supersedes: ["old"] }) }],
    ["it's linked from a decision", { [PAYOUTS]: linking({ type: "adr" }) }],
    ["it's linked from a postmortem", { "knowledge/postmortems/queue.md": linking({}, "We followed [this](../old.md).\n") }],
    ["it's linked from a glossary", { "knowledge/glossary.md": page({ id: "glossary", title: "Glossary" }, "**Jenkins**: see [the old deploy](old.md).\n") }],
    ["it's listed by its folder's index", { ...inOps, "knowledge/ops/README.md": page({ id: "ops", title: "Ops" }, "- [Gone](gone.md)\n") }],
    ["it's listed by the page its folder is named after", { ...inOps, "knowledge/ops.md": page({ id: "ops", title: "Ops" }, "- [Gone](ops/gone.md)\n") }],
    ["it's only named in code", { [PAYOUTS]: linking({}, "`[as here](old.md)`\n") }],
  ])("says nothing when %s", (_, files) => {
    expect(said(files)).toEqual([]);
  });

  it("goes by the version agents are served while a change waits, and by the list the change gives", () => {
    const { root } = repoOf({ ...RETIRED, [PAYOUTS]: linking({ status: "draft" }) });
    mkdirSync(join(root, COPIES_DIR), { recursive: true });
    writeFileSync(join(root, COPIES_DIR, "payouts.md"), linking());
    const waiting = () => lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.rule === "retired-link").map((d) => d.path);
    expect(loadRepo(root).verified!.size).toBe(1); // the premise: the copy is served
    expect(waiting()).toEqual([PAYOUTS]);
    writeFileSync(join(root, PAYOUTS), linking({ status: "draft", supersedes: ["old"] }));
    expect(waiting()).toEqual([]);
  });
});

describe("agents: a page that another replaces", () => {
  it("read names the replacement beside the text of a page that's still canonical", async () => {
    const ask = await agent(serve({ [OLD]: old(), [NEW]: next() }));
    expect(await ask("read", { id: "old" })).toMatchObject({ citable: true, content: "Deploy from the Jenkins job.\n", superseded_by: ["new"], note: SUPERSEDED_NOTE });
    // The page that replaces it is answered as it always was.
    const read = await ask("read", { id: "new" });
    expect(read).toMatchObject({ supersedes: ["old"] });
    expect(read).not.toHaveProperty("superseded_by");
    expect(read).not.toHaveProperty("note");
  });

  it("read names it when the old page's text is held back, after saying that it is", async () => {
    const ask = await agent(serve({ [OLD]: old({ status: "deprecated" }), [NEW]: next() }));
    const read = await ask("read", { id: "old" });
    expect(read).toMatchObject({ citable: false, gate_reason: "status is deprecated", superseded_by: ["new"], note: `${WITHHELD_NOTE} ${SUPERSEDED_NOTE}` });
    expect(read).not.toHaveProperty("content");
  });

  it("search names it on a result and on an excluded page, and says what to do once", async () => {
    const both = await (await agent(serve({ [OLD]: old(), [NEW]: next() })))("search", { query: "deploy" });
    expect(rows(both.results)).toEqual({ old: ["new"], new: undefined });
    expect(both.note).toBe(SUPERSEDED_NOTE);

    const gated = await (await agent(serve({ [OLD]: old({ status: "deprecated" }), [NEW]: next() })))("search", { query: "deploy" });
    expect(rows(gated.results)).toEqual({ new: undefined });
    expect(rows(gated.excluded)).toEqual({ old: ["new"] });
    expect(String(gated.note).endsWith(` ${SUPERSEDED_NOTE}`)).toBe(true);

    // With nothing replaced, it says nothing.
    const plain = await (await agent(serve({ [OLD]: old(), [NEW]: next({ supersedes: [] }) })))("search", { query: "deploy" });
    expect(rows(plain.results)).toEqual({ old: undefined, new: undefined });
    expect(plain).not.toHaveProperty("note");
  });

  it("a replacement past its review date still counts, and a draft or a deprecated one doesn't", async () => {
    const named = async (fm: Record<string, unknown>) => (await (await agent(serve({ [OLD]: old(), [NEW]: next(fm) })))("read", { id: "old" })) as Row & { note?: string };
    expect((await named({ last_verified: "2025-01-01" })).superseded_by).toEqual(["new"]);
    for (const status of ["draft", "deprecated"]) {
      const read = await named({ status });
      expect(read, status).not.toHaveProperty("superseded_by");
      expect(read, status).not.toHaveProperty("note");
    }
  });

  it("a page left open is answered anew once another comes to replace it", async () => {
    const repo = repoOf({ [OLD]: old(), [NEW]: next({ supersedes: [] }) });
    const service = open(repo.root);
    expect(await service.read({ id: "old" })).not.toHaveProperty("superseded_by");
    writeFileSync(join(repo.root, NEW), next());
    service.invalidate();
    expect(await service.read({ id: "old" })).toMatchObject({ superseded_by: ["new"] });
  });
});

describe("a replacement the reader can't see", () => {
  const files = { [OLD]: old(), [NEW]: next({ acl: "security" }), "knowledge/else.md": page({ id: "else", title: "Another page" }, "Something else.\n") };
  const failure = async (p: Promise<unknown>) => p.then(() => ({ code: "none", message: "it was taken" }), (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));

  it("isn't told of: the answers are byte for byte those of a repo with no such page", async () => {
    const without: Record<string, string> = { ...files };
    delete without[NEW];
    const answers = async (f: Record<string, string>, who: Identity) => {
      const ask = await agent(serve(f, who));
      // The scores differ with how many pages there are, whoever asks.
      const found = JSON.stringify(await ask("search", { query: "Jenkins deploy" })).replace(/"score":[\d.]+/g, "");
      return [JSON.stringify(await ask("read", { id: "old" })), found];
    };
    expect(await answers(files, LOCAL)).toEqual(await answers(without, LOCAL));
    // The control: someone on the team is told, in both.
    for (const answer of await answers(files, SECURITY)) expect(answer).toContain('"superseded_by":["new"]');
  });

  it("marks the session of someone who is told: it can't be written on another audience's page", async () => {
    for (const see of [(s: KnowledgeService) => s.read({ id: "old" }), (s: KnowledgeService) => s.search({ query: "Jenkins" })]) {
      const s = serve(files, SECURITY);
      const seen = JSON.stringify(await see(s));
      expect(seen).toContain('"superseded_by":["new"]');
      expect(await failure(s.proposeEdit({ id: "else", append: "More.", reason: "r" }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
    }
    // The control: with nothing told, the same edit is taken.
    const s = serve({ ...files, [NEW]: next({ acl: "security", supersedes: [] }) }, SECURITY);
    await s.read({ id: "old" });
    expect(await failure(s.proposeEdit({ id: "else", append: "More.", reason: "r" }))).toMatchObject({ code: "none" });
  });

  it("nor on the old page, whose readers aren't told either; a fresh session can retire it", async () => {
    const s = serve(files, SECURITY);
    await s.read({ id: "old" });
    expect(await failure(s.proposeEdit({ id: "old", append: "Replaced by a page only security can see.", reason: "r" }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
    expect(await failure(serve(files, SECURITY).proposeEdit({ id: "old", frontmatter: { status: "deprecated" }, reason: "It's retired." }))).toMatchObject({ code: "none" });
  });

  it("the web app's own views don't give it, or mark their session with it", async () => {
    const s = serve(files, SECURITY);
    for (const answer of [await s.uiPage({ id: "old" }), await s.uiSearch({ query: "Jenkins" })]) {
      expect(JSON.stringify(answer)).toContain("Deploy with Jenkins"); // the premise: it's the old page they gave
      expect(JSON.stringify(answer)).not.toContain("superseded_by");
    }
    expect(await failure(s.proposeEdit({ id: "else", append: "More.", reason: "r" }))).toMatchObject({ code: "none" });
  });
});

describe("a page replaced more than once", () => {
  const MID = "knowledge/mid.md";
  const mid = (fm: Record<string, unknown> = {}) => page({ id: "mid", title: "Deploy with Spinnaker", status: "deprecated", supersedes: ["old"], ...fm });
  const last = { [OLD]: old({ status: "deprecated" }), [NEW]: next({ supersedes: ["mid"] }) };
  const by = async (files: Record<string, string>, who: Identity = LOCAL) => ((await serve(files, who).read({ id: "old" })) as Row).superseded_by;

  it("names the page in force, past the ones retired on the way to it", async () => {
    expect(await by({ ...last, [MID]: mid() })).toEqual(["new"]);
    // One that's still canonical is where it stops: its own answer goes on from there.
    expect(await by({ ...last, [MID]: mid({ status: "canonical" }) })).toEqual(["mid"]);
    // A draft on the way replaced nothing.
    expect(await by({ ...last, [MID]: mid({ status: "draft" }) })).toBeUndefined();
  });

  it("doesn't name a page reached only through one the reader can't see", async () => {
    const files = { ...last, [MID]: mid({ acl: "security" }) };
    expect(await by(files)).toBeUndefined();
    expect(await by(files, SECURITY)).toEqual(["new"]);
  });

  it("marks the session with a team's retired page on the way, though the page named is everyone's", async () => {
    const files = { ...last, [MID]: mid({ acl: "security" }), "knowledge/else.md": page({ id: "else", title: "Another page" }, "Something else.\n") };
    const edit = (s: KnowledgeService) => s.proposeEdit({ id: "else", append: "More.", reason: "r" });
    for (const see of [(s: KnowledgeService) => s.read({ id: "old" }), (s: KnowledgeService) => s.search({ query: "Jenkins" })]) {
      const s = serve(files, SECURITY);
      expect(JSON.stringify(await see(s))).toContain('"superseded_by":["new"]');
      await expect(edit(s)).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
    }
    // The control: where that retired page leads nowhere, nothing of it was told.
    const s = serve({ ...files, [NEW]: next({ supersedes: [] }) }, SECURITY);
    expect(await s.read({ id: "old" })).not.toHaveProperty("superseded_by");
    await edit(s);
  });

  it("ends where pages replace each other, and lint warns of both", async () => {
    const files = { [OLD]: old({ supersedes: ["new"] }), [NEW]: next() };
    expect(await by(files)).toEqual(["new"]);
    expect(await serve(files).read({ id: "new" })).toMatchObject({ superseded_by: ["old"] });
    expect(lintRepo(repoOf(files), NOW).diagnostics.filter((d) => d.rule === "superseded-canonical").map((d) => d.path)).toEqual([NEW, OLD]);
    expect(await by({ [OLD]: old({ status: "deprecated", supersedes: ["mid"] }), [MID]: mid() })).toBeUndefined();
  });

  it("gives an id once, however often it's listed", async () => {
    expect(await by({ [OLD]: old(), [NEW]: next({ supersedes: ["old", "old", "mid"] }), [MID]: mid() })).toEqual(["new"]);
  });
});

describe("the web app: a page that another replaces", () => {
  const ELSE = { "knowledge/else.md": page({ id: "else", title: "Another page" }, "Something else.\n") };
  const NAMED = { pages: [{ id: "new", title: "Deploy with Argo" }], others: 0 };
  const view = async (files: Record<string, string>, who?: Identity) => (await serve(files, who).uiPage({ id: "old" })) as { replaced_by: unknown };
  const edit = (s: KnowledgeService, id = "else") => s.proposeEdit({ id, append: "More.", reason: "r" });

  it("names what replaced it by title, retired or still canonical, past the ones retired on the way", async () => {
    expect((await view({ [OLD]: old({ status: "deprecated" }), [NEW]: next() })).replaced_by).toEqual(NAMED);
    expect((await view({ [OLD]: old(), [NEW]: next() })).replaced_by).toEqual(NAMED);
    const mid = page({ id: "mid", title: "Deploy with Spinnaker", status: "deprecated", supersedes: ["old"] });
    expect((await view({ [OLD]: old({ status: "deprecated" }), [NEW]: next({ supersedes: ["mid"] }), "knowledge/mid.md": mid })).replaced_by).toEqual(NAMED);
    // And says so where nothing did, which an older server leaves out.
    expect((await view({ [OLD]: old({ status: "deprecated" }), [NEW]: next({ status: "draft" }) })).replaced_by).toEqual({ pages: [], others: 0 });
  });

  it.each([
    ["a team's page", { [NEW]: next({ acl: "security" }) }],
    ["everyone's page, reached through a team's retired one", { [NEW]: next({ supersedes: ["mid"] }), "knowledge/mid.md": page({ id: "mid", title: "Mid", acl: "security", status: "deprecated", supersedes: ["old"] }) }],
    ["everyone's page, whose title names a team's", { [NEW]: next({ title: "Deploy as in [the keys](keys.md)" }), "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }) }],
  ])("counts %s, and names it once asked, which counts as reading it", async (_, by) => {
    const files = { [OLD]: old({ status: "deprecated" }), ...ELSE, ...by };
    const s = serve(files, SECURITY);
    expect(await s.uiPage({ id: "old" })).toMatchObject({ replaced_by: { pages: [], others: 1 } });
    // Nothing of a team's was shown, so the tab can still save the page it reads, and another.
    expect(await s.uiPage({ id: "old" })).not.toHaveProperty("blocked_by");
    await edit(s);

    const asked = serve(files, SECURITY);
    const all = (await asked.uiPage({ id: "old", all: true })) as { replaced_by: { pages: { id: string }[]; others: number }; blocked_by?: string[] };
    expect(all.replaced_by).toMatchObject({ pages: [{ id: "new" }], others: 0 });
    expect(all.blocked_by).toEqual(["security"]);
    for (const id of ["else", "old"]) await expect(edit(asked, id), id).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });

    // Someone on no team isn't told that there's one.
    if (by[NEW]!.includes("acl: security")) expect((await view(files)).replaced_by).toEqual({ pages: [], others: 0 });
  });

  it("names a team's page by itself on that team's own page", async () => {
    expect((await view({ [OLD]: old({ acl: "security" }), [NEW]: next({ acl: "security" }) }, SECURITY)).replaced_by).toEqual(NAMED);
  });
});

describe("on random pages", () => {
  it("each reader is told what a repo without the pages hidden from them would tell", async () => {
    const r = rng(5);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    let [told, differ, counted] = [0, 0, 0];
    /** A page's view, but for the pages it says it replaces: an id that's no page at all is shown there, a hidden page's isn't. */
    const viewed = async (s: KnowledgeService, id: string, all: boolean) => {
      const { supersedes: _, ...rest } = (await s.uiPage({ id, all })) as { supersedes: string[]; replaced_by: { pages: { id: string }[]; others: number } };
      return rest;
    };
    for (let round = 0; round < 15; round++) {
      const ids = Array.from({ length: 9 }, (_, n) => `p${n}`);
      const all = Object.fromEntries(ids.map((id) => [
        `knowledge/${id}.md`,
        page({ id, title: `Page ${id}`, status: pick(["canonical", "canonical", "deprecated", "deprecated", "draft"]), acl: pick(["internal", "internal", "security", "payments"]), supersedes: Array.from({ length: Math.floor(r() * 3) }, () => pick(ids)) }),
      ]));
      const repo = repoOf(all);
      for (const teams of [[], ["security"], ["security", "payments"]]) {
        const who: Identity = { ...LOCAL, teams: new Set(teams) };
        const seen = repo.pages.filter((p) => canSee(p, who));
        const [full, cut] = [serve(all, who), serve(Object.fromEntries(seen.filter((p) => p.id !== "index").map((p) => [p.path, all[p.path]!])), who)];
        for (const { id } of seen) {
          const [a, b] = [await full.read({ id }), await cut.read({ id })] as (Row & { note?: string })[];
          expect([a!.superseded_by, a!.note], `round ${round}, ${id} to [${teams}]`).toEqual([b!.superseded_by, b!.note]);
          if (a!.superseded_by) told++;
          if (replacedBy(repo, { id }).pages.length !== (a!.superseded_by ?? []).length) differ++;
          // The page's view: the same, all of it, and it names what agents are told of, or by itself only what's for its own readers.
          const view = await viewed(full, id, false);
          expect(view, `round ${round}, the view of ${id} to [${teams}]`).toEqual(await viewed(cut, id, false));
          const { pages, others } = view.replaced_by;
          const acl = (p: string) => repo.byId.get(p)!.acl;
          expect(pages.filter((p) => acl(p.id) !== "internal" && acl(p.id) !== acl(id))).toEqual([]);
          expect(pages.length + others).toBe((a!.superseded_by ?? []).length);
          counted += others;
          const all = await viewed(full, id, true);
          expect(all).toEqual(await viewed(cut, id, true));
          expect(all.replaced_by).toEqual({ pages: (a!.superseded_by ?? []).map((p) => expect.objectContaining({ id: p })), others: 0 });
        }
      }
    }
    // It wasn't silent throughout, and hidden pages did make a difference it had to keep to itself.
    expect(told).toBeGreaterThan(40);
    expect(differ).toBeGreaterThan(20);
    expect(counted).toBeGreaterThan(10);
  }, 60_000);
});

describe("a folder, while a change waits to be verified", () => {
  it("goes by the version agents are served, of either page", async () => {
    const { root } = repoOf({ [OLD]: old(), [NEW]: next({ supersedes: [] }) });
    const service = open(root);
    // The replacement's page is edited, by a tool: a draft whose verified version agents still get.
    await service.proposeEdit({ id: "new", append: "One more step.", reason: "r" });
    writeFileSync(join(root, NEW), readFileSync(join(root, NEW), "utf8").replace("supersedes: []", "supersedes: [old]"));
    service.invalidate();
    const answer = await service.read({ id: "new" });
    expect(answer).toMatchObject({ pending: true, status: "canonical", supersedes: [] }); // the premise
    expect(await service.read({ id: "old" })).not.toHaveProperty("superseded_by");

    // And one that did replace it, in its verified version, still does.
    const replaced = repoOf({ [OLD]: old(), [NEW]: next() }).root;
    const kept = open(replaced);
    await kept.proposeEdit({ id: "new", append: "One more step.", reason: "r" });
    await kept.proposeEdit({ id: "old", append: "One more step.", reason: "r" });
    expect(loadRepo(replaced).byId.get("old")!.status).toBe("draft"); // the premise
    expect(await kept.read({ id: "old" })).toMatchObject({ pending: true, citable: true, superseded_by: ["new"] });
    expect(lintRepo(loadRepo(replaced), NOW).diagnostics.map((d) => [d.path, d.rule])).toContainEqual([OLD, "superseded-canonical"]);
  });
});
