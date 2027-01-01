import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { candidatesIn } from "../src/core/freshness.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import type { MirrorPage } from "../src/core/mirror-view.js";
import { namesAsWords, parseQuery, SearchIndex } from "../src/core/search.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { type Rng, rng } from "./acl-oracle.js";
import { gitAt } from "./git-fixture.js";
import { copyAcme, fixedIdentity, INDEX, makeRepo, NOW, page } from "./helpers.js";
import { ALL_SPACES, mirrorPage, serveMirror, writeMirror } from "./mirror-helpers.js";

// What an alert gives whoever answers it: its name in capitals, and its runbook's address. Both searches
// find the page by either: the agents' `search`, and people's `ui_search`.

// As it is, and counted: how many times a page's text is parsed for the files it names.
vi.mock("../src/core/freshness.js", async (original) => {
  const real = await original<typeof import("../src/core/freshness.js")>();
  return { ...real, candidatesIn: vi.fn(real.candidatesIn) };
});

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const service = (root: string, who: Identity = LOCAL_IDENTITY) => {
  const s = new KnowledgeService(root, fixedIdentity(who), () => NOW, new RepoLoader(root, { positions: true }));
  cleanups.push(() => s.close());
  return s;
};
const SECURITY: Identity = { ...LOCAL_IDENTITY, teams: new Set(["security"]) };
const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\nsite_url: https://docs.example.com/docs/\n";
const CODEOWNERS = "/knowledge/ @acme/platform\n/knowledge/security/ @acme/security\n";

/** A repo of `pages` (path under `knowledge/` → frontmatter and body), beside its index. */
function repoOf(pages: Record<string, [fm: Record<string, unknown>, body: string]>): string {
  const files = Object.fromEntries(Object.entries(pages).map(([path, [fm, body]]) => [`knowledge/${path}`, page(fm, body)]));
  const { root, cleanup } = makeRepo({ ...INDEX, ...files }, { config: CONFIG, codeowners: CODEOWNERS });
  cleanups.push(cleanup);
  return root;
}

/** Both searches' answers to `query`: the ids found, and those left out. */
async function both(s: KnowledgeService, query: string, filters: { type?: "runbook"; include_stale?: boolean } = {}) {
  const ids = (a: { results: { id: string }[]; excluded: { id: string }[] }) => ({ found: a.results.map((r) => r.id), excluded: a.excluded.map((r) => r.id) });
  return { agents: ids(await s.search({ query, limit: 25, ...filters })), people: ids(await s.uiSearch({ query, limit: 100, ...filters })) };
}
const same = (answer: { found: string[]; excluded: string[] }) => ({ agents: answer, people: answer });

describe("a name in capitals", () => {
  it("is cut where its words end", () => {
    const cut = (name: string) => namesAsWords(name, () => false);
    expect(["DiskFull", "HTTPErrorRateHigh", "Kafka2ConsumerLag", "KubePodCrashLooping", "etcdNoLeader"].map(cut)).toEqual(["Disk Full", "HTTP Error Rate High", "Kafka2 Consumer Lag", "Kube Pod Crash Looping", "etcd No Leader"]);
    // Not a name: a word, an acronym, a plural of one, a version.
    for (const word of ["Disk", "disk", "HTTP", "p99", "v2", "disk_full", "deploy to Production"]) expect(cut(word)).toBe(word);
    expect(namesAsWords("DiskFull or HighLoad", (term) => term === "diskfull")).toBe("DiskFull or High Load");
  });

  const PAGES = {
    "disk.md": [{ id: "disk", title: "When a disk is full" }, "Free some space first.\n"],
    "load.md": [{ id: "load", title: "High load" }, "Find the process with `top`.\n"],
    "old.md": [{ id: "old", title: "Disk swap, full steps", status: "draft" }, "Swap it.\n"],
  } satisfies Record<string, [Record<string, unknown>, string]>;

  it("finds the page that has its words, where no page has it whole", async () => {
    const s = service(repoOf(PAGES));
    expect(await both(s, "DiskFull")).toEqual(same({ found: ["disk"], excluded: ["old"] }));
    // What's shown of the page is cut and marked by those words.
    const shown = (await s.uiSearch({ query: "DiskFull" })).results[0]!;
    expect(shown.marks.title.map(([from, to]) => shown.title.slice(from, to))).toEqual(["disk", "full"]);
    const long = service(repoOf({ "long.md": [{ id: "long", title: "Volumes" }, `${"Nothing here. ".repeat(60)}\n\nWhen the disk is full, free some space.\n\n${"Nor here. ".repeat(60)}\n`] }));
    for (const { results } of [await long.search({ query: "DiskFull" }), await long.uiSearch({ query: "DiskFull" })]) expect(results[0]!.snippet).toContain("disk is full");
  });

  it("counts a word the query has already once", async () => {
    const s = service(repoOf(PAGES));
    const scores = async (query: string) => (await s.search({ query })).results.map((r) => [r.id, r.score]);
    expect(await scores("disk DiskFull")).toEqual(await scores("disk full"));
    const words = (query: string) => new SearchIndex([{ title: "Disk", body: "full" }], { positions: true }).match(parseQuery(query), () => true).hits;
    expect(words("disk DiskFull ")).toEqual(words("disk full "));
  });

  it("changes nothing where a page has it whole", async () => {
    const s = service(repoOf({ ...PAGES, "alerts.md": [{ id: "alerts", title: "Alerts" }, "DiskFull pages the on-call person.\n"] }));
    expect(await both(s, "DiskFull")).toEqual(same({ found: ["alerts"], excluded: [] }));
    expect(await both(s, "DiskFull HighLoad")).toEqual(same({ found: ["load", "alerts"], excluded: [] }));
  });

  it("looks among the pages the filters take", async () => {
    const s = service(repoOf({ ...PAGES, "alerts.md": [{ id: "alerts", title: "Alerts" }, "DiskFull pages the on-call person.\n"], "rb.md": [{ id: "rb", title: "Disk full", type: "runbook" }, "Free some space.\n"] }));
    expect(await both(s, "DiskFull", { type: "runbook" })).toEqual(same({ found: ["rb"], excluded: [] }));
  });

  it("in people's search, comes after what's still being typed, a typo, and quotes", async () => {
    const s = service(repoOf({ ...PAGES, "alerts.md": [{ id: "alerts", title: "Alerts" }, "NodeDiskPressure pages the on-call person.\n"] }));
    const found = async (query: string) => (await s.uiSearch({ query })).results.map((r) => r.id);
    expect(await found("NodeDisk")).toEqual(["alerts"]);
    expect(await found("NodeDiskPresure ")).toEqual(["alerts"]);
    // Its last word is still being typed while the name is: `Lo`, on its way to `load`.
    expect(await found("NodeLo")).toEqual(["load"]);
    expect(await found("NodeLo ")).toEqual([]);
    // In quotes it's what's written or nothing: made a phrase, its words would have to stand together, and hide the page that `load` finds.
    expect(await found('load "DiskFull"')).toEqual(["load"]);
    expect(await found('"DiskFull"')).toEqual([]);
  });

  it("is looked for whole in the mirrored pages the reader can see, too", async () => {
    const search = async (query: string, more: MirrorPage[] = []) => {
      const acme = copyAcme();
      cleanups.push(acme.cleanup);
      serveMirror(acme.root);
      await writeMirror(acme.root, { ...ALL_SPACES, OPS: more });
      const { results, excluded, mirrored } = await service(acme.root).search({ query });
      return { pages: [...results, ...excluded].map((p) => p.id), mirrored: mirrored?.map((m) => m.id) ?? [] };
    };
    const asWords = await search("canary rollout");
    expect(asWords.pages.length * asWords.mirrored.length).toBeGreaterThan(0);
    expect(await search("CanaryRollout")).toEqual(asWords);
    const whole = (acl: string) => mirrorPage("OPS", "1", "Old alerts", "CanaryRollout pages the on-call person.", { acl });
    expect(await search("CanaryRollout", [whole("internal")])).toEqual({ pages: [], mirrored: ["mirror:confluence:OPS:1"] });
    expect(await search("CanaryRollout", [whole("security")])).toEqual(asWords);
  });
});

describe("a page's address or path", () => {
  // `target` has none of the words of its own address in its text.
  const PAGES = {
    "runbooks/free-space.md": [{ id: "target", title: "When a volume fills up", slug: "/on-call/space" }, "Delete old logs.\n"],
    "guides/runbooks.md": [{ id: "guide", title: "Writing runbooks" }, "Runbooks on free space, and all our knowledge, live on GitHub.\n"],
    "runbooks/late.md": [{ id: "late", title: "Reindex", last_verified: "2025-01-01" }, "Reindex.\n"],
    "security/keys.md": [{ id: "vault", title: "Vault", acl: "security", owner_team: "security" }, "Unseal it.\n"],
  } satisfies Record<string, [Record<string, unknown>, string]>;

  it("puts the page first, and the rest as they rank", async () => {
    const s = service(repoOf(PAGES));
    for (const address of [
      "https://github.com/acme/knowledge/blob/main/knowledge/runbooks/free-space.md",
      "https://github.com/acme/knowledge/blob/main/knowledge/runbooks/free-space.md#steps",
      "https://docs.example.com/docs/on-call/space",
      "http://127.0.0.1:4747/r/kb/p/target",
      "knowledge/runbooks/free-space.md",
      "runbooks/free-space.md",
      "/runbooks/free-space.md",
      'free space: runbook_url="https://docs.example.com/docs/on-call/space"',
      "[runbook](https://docs.example.com/docs/on-call/space), on free space",
      "free space (see runbooks/free-space.md).",
      "Free space first: see runbooks/free-space.md.",
      `${"and/or ".repeat(10)}runbooks/free-space.md`,
    ]) {
      const { agents, people } = await both(s, address);
      expect(agents.found[0], address).toBe("target");
      expect(people.found[0], address).toBe("target");
      expect(agents.found.filter((id) => id === "target"), address).toHaveLength(1);
    }
    expect(await both(s, "runbooks/free-space.md")).toEqual(same({ found: ["target", "guide"], excluded: [] }));
    expect((await s.uiSearch({ query: "runbooks/free-space.md" })).total).toBe(2);
    // A pasted log can hold any number of words with a `/`: the first few are read.
    expect((await both(s, `${"and/or ".repeat(50)}runbooks/free-space.md`)).agents.found).toEqual(["guide"]);
  });

  it("gives it the score its words earn, however many pages rank above it", async () => {
    const others = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`g${i}.md`, [{ id: `g${i}`, title: "Runbooks for space" }, "Runbooks, space.\n"] as [Record<string, unknown>, string]]));
    const s = service(repoOf({ ...others, "runbooks/space.md": [{ id: "target", title: "When a volume fills up" }, `Delete old logs, for space. ${"Then wait. ".repeat(50)}\n`] }));
    const alone = (await s.search({ query: "runbooks space md", limit: 25 })).results.find((r) => r.id === "target")!.score;
    expect(alone).toBeGreaterThan(0);
    expect((await s.search({ query: "runbooks/space.md", limit: 1 })).results.map((r) => [r.id, r.score])).toEqual([["target", alone]]);
  });

  it("reads a page at the top of the knowledge root by its file's name", async () => {
    const s = service(repoOf({ "operations.md": [{ id: "ops", title: "Night shift" }, "Who to call.\n"], "guide.md": [{ id: "guide", title: "Guide" }, "Read it.\n"] }));
    for (const query of ["operations.md", "see operations.md."]) expect(await both(s, query), query).toEqual(same({ found: ["ops"], excluded: [] }));
  });

  it("takes no result's place: one left out is beside what the words find", async () => {
    const page = (id: string, status: string, body: string): [Record<string, unknown>, string] => [{ id, title: id, status }, body];
    const s = service(repoOf({ "x/a.md": page("a", "draft", "node node node node\n"), "x/b.md": page("b", "draft", "node node node\n"), "x/c.md": page("c", "canonical", `node ${"other ".repeat(40)}\n`), "x/d.md": page("d", "draft", "Nothing.\n") }));
    const ids = async (query: string) => (await s.search({ query, limit: 1 })).results.map((r) => r.id);
    expect(await ids("node")).toEqual(["c"]);
    expect(await ids("node knowledge/x/d.md")).toEqual(["c"]);
  });

  it("reads a path with a space in it, given alone", async () => {
    const s = service(repoOf({ "runbooks/free space.md": [{ id: "target", title: "When a volume fills up" }, "Delete old logs.\n"] }));
    expect(await both(s, " runbooks/free space.md ")).toEqual(same({ found: ["target"], excluded: [] }));
  });

  it("lists it as left out where the gate keeps it out, and not where a filter does", async () => {
    const s = service(repoOf(PAGES));
    expect(await both(s, "knowledge/runbooks/late.md")).toEqual(same({ found: ["guide"], excluded: ["late"] }));
    expect((await both(s, "knowledge/runbooks/late.md", { include_stale: true })).people.found).toEqual(["late", "guide"]);
    expect(await both(s, "runbooks/free-space.md", { type: "runbook" })).toEqual(same({ found: [], excluded: [] }));
    // What the search page offers when nothing matched counts it: the page named, and the guide, which has `space` in it.
    expect((await s.uiSearch({ query: "https://docs.example.com/docs/on-call/space", type: "runbook" })).left_out).toMatchObject({ filters: 2 });
  });

  it("says nothing of one the reader can't see, or that isn't there", async () => {
    const root = repoOf(PAGES);
    const s = service(root);
    for (const path of ["security/keys.md", "security/nosuch.md"]) expect(await both(s, `knowledge/${path}`), path).toEqual(same({ found: ["guide"], excluded: [] }));
    expect((await both(service(root, SECURITY), "security/keys.md")).people.found[0]).toBe("vault");
    // People of different teams share a load of the pages, as `docsworth serve`'s sessions do.
    const loader = new RepoLoader(root, { positions: true });
    cleanups.push(() => loader.close());
    const first = async (who: Identity) => (await new KnowledgeService(root, fixedIdentity(who), () => NOW, loader).search({ query: "knowledge/security/keys.md" })).results.map((r) => r.id)[0];
    expect([await first(LOCAL_IDENTITY), await first(SECURITY), await first(LOCAL_IDENTITY)]).toEqual(["guide", "vault", "guide"]);
  });

  it("isn't taken from a page they see by one they can't, or by one that didn't load", async () => {
    const hidden = (path: string, fm: Record<string, unknown>) => ({ [path]: [{ id: "hidden", title: "Hidden", acl: "security", owner_team: "security", ...fm }, "Hidden.\n"] as [Record<string, unknown>, string] });
    const broken = (path: string, fm: Record<string, unknown>) => ({ [path]: [{ type: null, ...fm }, "Broken.\n"] as [Record<string, unknown>, string] });
    // On a branch called `topic/knowledge`, or a deeper file on one called `topic`.
    const onBranch = "https://github.com/acme/knowledge/blob/topic/knowledge/knowledge/runbooks/free-space.md";
    const ownPath = "https://docs.example.com/docs/runbooks/free-space";
    for (const [address, other] of [
      [ownPath, hidden("a.md", { slug: "/runbooks/free-space" })],
      [ownPath, broken("a.md", { slug: "/runbooks/free-space" })],
      [onBranch, hidden("knowledge/runbooks/free-space.md", {})],
      [onBranch, broken("knowledge/runbooks/free-space.md", {})],
      ["free space, all our knowledge live on GitHub: https://kb.example.com/p/target", hidden("a.md", { id: "target" })],
    ] as const) {
      const found = (await both(service(repoOf({ ...PAGES, ...other })), address)).agents.found;
      expect(found[0], `${address}, beside ${JSON.stringify(other)}`).toBe("target");
    }
  });

  it("taints with the page it puts first, as any result does", async () => {
    const root = repoOf(PAGES);
    const taints = async (query: string) => {
      const s = service(root, SECURITY);
      await s.search({ query });
      return [...(s as unknown as { tainted: Set<string> }).tainted];
    };
    expect(await taints("runbooks/free-space.md")).toEqual([]);
    expect(await taints("security/keys.md")).toEqual(["security"]);
  });
});

describe("an address on GitHub, in local mode", () => {
  const ADDRESS = "https://github.com/acme/knowledge/blob/main/knowledge/target.md";
  /** A folder whose config names no repository, with pages that have more of the address's words than the one it names. */
  function local() {
    const pages = { "target": "Nothing here.\n", "about": "GitHub, acme, knowledge, blob, main, target, md.\n" };
    const files = Object.fromEntries(Object.entries(pages).map(([id, body]) => [`knowledge/${id}.md`, page({ id, title: "T" }, body)]));
    const { root, cleanup } = makeRepo({ ...INDEX, ...files, "knowledge/security/keys.md": page({ id: "keys", title: "T", acl: "security", owner_team: "security" }, "Nothing here.\n") }, { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n", codeowners: CODEOWNERS });
    cleanups.push(cleanup);
    return { root, git: gitAt(root).git };
  }

  it("names the page where it's in the repository `origin` names, asked of git once a load", async () => {
    const { root, git } = local();
    git(["remote", "add", "origin", "https://github.com/acme/knowledge.git"]);
    const s = service(root);
    expect((await both(s, ADDRESS)).agents.found[0]).toBe("target");
    expect((await both(s, ADDRESS.replace("acme/knowledge", "acme/other"))).agents.found[0]).toBe("about");
    git(["remote", "set-url", "origin", "https://github.com/acme/other.git"]);
    expect((await both(s, ADDRESS)).agents.found[0]).toBe("target");
    s.reload();
    expect((await both(s, ADDRESS)).agents.found[0]).toBe("about");
  });

  it("says no more of a hidden page than of one that isn't there", async () => {
    const { root, git } = local();
    git(["remote", "add", "origin", "https://github.com/acme/knowledge.git"]);
    const at = (path: string) => `https://github.com/acme/knowledge/blob/main/knowledge/${path}`;
    const s = service(root);
    expect(await both(s, at("security/keys.md"))).toEqual(await both(s, at("security/nope.md")));
    expect((await both(service(root, SECURITY), at("security/keys.md"))).agents.found[0]).toBe("keys");
  });
});

describe("a file's path", () => {
  const COMMIT = "a".repeat(40);
  const names = (path: string, repo = "acme/shop") => ({ sources: [{ repo, path, commit: COMMIT }] });
  // `words` has every word of the path, more often than the pages that describe the file.
  const PAGES = {
    "words.md": [{ id: "words", title: "Scripts that deploy: sh" }, "Deploy scripts, sh, deploy scripts, sh.\n"],
    "source.md": [{ id: "source", title: "Shipping", ...names("scripts/deploy.sh") }, "Ship it.\n"],
    "text.md": [{ id: "text", title: "Waiting" }, `${"It waits for the region. ".repeat(20)}\n\n    ./scripts/deploy.sh --wait 90\n`],
    "folder.md": [{ id: "folder", title: "Folders" }, "Everything is in `scripts/`, and `deploy.sh` is one.\n"],
  } satisfies Record<string, [Record<string, unknown>, string]>;

  it("puts the pages that describe it first: by `sources`, then by their text, then the rest as they rank", async () => {
    const s = service(repoOf(PAGES));
    for (const asked of ["scripts/deploy.sh", "./scripts/deploy.sh", "scripts/deploy.sh:12", "why does `scripts/deploy.sh` wait?", "(see scripts/deploy.sh)."]) {
      const { agents, people } = await both(s, asked);
      expect(agents.found, asked).toEqual(["source", "text", "words", "folder"]);
      expect(people.found.slice(0, 3), asked).toEqual(["source", "text", "words"]);
    }
    expect((await both(s, "scripts deploy sh")).agents.found[0]).toBe("words");
    const spaced = service(repoOf({ ...PAGES, "spaced.md": [{ id: "spaced", title: "Spaced" }, `${"Filler. ".repeat(20)} [it](../scripts/free%20\\_space.sh)\n`] }));
    expect((await both(spaced, "scripts/free _space.sh")).agents.found[0]).toBe("spaced");
    // Another file, that no page describes.
    expect((await both(s, "scripts/deploy.py")).agents.found[0]).toBe("words");
  });

  it("knows it by its whole path alone, from the page's folder or the repository's top", async () => {
    const s = service(
      repoOf({
        "words.md": [{ id: "words", title: "Infra ops restart: sh, restart sh" }, "Infra ops, restart sh.\n"],
        "ops/ending.md": [{ id: "ending", title: "Ending" }, `${"Filler. ".repeat(40)} \`ops/restart.sh\`\n`],
        "ops/link.md": [{ id: "link", title: "Link" }, `${"Filler. ".repeat(60)} [the script](../../infra/ops/re%73tart.sh)\n`],
      }),
    );
    expect((await both(s, "infra/ops/restart.sh")).agents.found).toEqual(["link", "words", "ending"]);
  });

  it("reads a path as the page does: the file nearer to it, where there is one", async () => {
    const files = (at: string) => ({ [`${at}/scripts/deploy.sh`]: "echo\n" });
    const pages = {
      "words.md": [{ id: "words", title: "Scripts that deploy: sh, knowledge" }, "Deploy scripts, sh.\n"],
      "a.md": [{ id: "near", title: "Near" }, `${"Filler. ".repeat(20)} \`scripts/deploy.sh\`\n`],
      "b.md": [{ id: "link", title: "Link" }, `${"Filler. ".repeat(40)} [it](../scripts/./deploy.sh)\n`],
    } satisfies Record<string, [Record<string, unknown>, string]>;
    const found = async (...at: string[]) => {
      const root = repoOf(pages);
      gitAt(root).write(Object.assign({}, ...at.map(files)));
      const s = service(root);
      const [top, nearer] = [await both(s, "scripts/deploy.sh"), await both(s, "knowledge/scripts/deploy.sh")];
      for (const { agents, people } of [top, nearer]) expect(people).toEqual(agents);
      return [top.agents.found.slice(0, 2), nearer.agents.found.slice(0, 1)];
    };
    expect(await found(".")).toEqual([["near", "link"], ["near"]]);
    expect(await found(".", "knowledge")).toEqual([["link", "words"], ["near"]]);
  });

  it("doesn't say whether a nearer file is there, where a page the reader can't see is beside it", async () => {
    const root = (more: Record<string, string>) => {
      const at = repoOf({
        "security/keys.md": [{ id: "vault", title: "Vault", acl: "security", owner_team: "security" }, "# V\n"],
        "words.md": [{ id: "words", title: "Security keys, assets, run: sh" }, "Security keys, assets, run sh.\n"],
        "a.md": [{ id: "a", title: "A" }, `${"Filler. ".repeat(20)} \`security/run.sh\`, \`Security/run.sh\`, \`security/keys.assets/run.sh\`\n`],
      });
      gitAt(at).write(more);
      return at;
    };
    const [without, beside] = [root({}), root({ "knowledge/security/run.sh": "echo\n", "knowledge/security/keys.assets/run.sh": "echo\n" })];
    for (const asked of ["security/run.sh", "Security/run.sh", "security/keys.assets/run.sh"]) {
      const answer = await both(service(beside), asked);
      expect(answer, asked).toEqual(await both(service(without), asked));
      // Someone who sees that page is told which file the path is.
      const theirs = (at: string) => both(service(at, SECURITY), asked).then(({ agents }) => agents.found[0]);
      if (asked !== "Security/run.sh") expect([await theirs(without), await theirs(beside)], asked).toEqual(["a", "words"]);
    }
  });

  it("reads one at the top, by a name with no extension only where it's all that's asked", async () => {
    const s = service(
      repoOf({
        "words.md": [{ id: "words", title: "Makefile, compose yml" }, "Makefile, compose yml.\n"],
        "source.md": [{ id: "source", title: "Building", ...names("Makefile") }, "Build it.\n"],
        "link.md": [{ id: "link", title: "Services" }, `${"Filler. ".repeat(40)} [the services](../compose.yml), as \`compose.yml\`\n`],
        "name.md": [{ id: "name", title: "Name" }, "It's \`compose.yml\`.\n"],
      }),
    );
    expect((await both(s, "Makefile")).agents.found).toEqual(["source", "words"]);
    expect((await both(s, "the Makefile")).agents.found).toEqual(["words"]);
    // A name alone is a file beside the page, which this one isn't.
    expect((await both(s, "what is compose.yml?")).agents.found).toEqual(["link", "words", "name"]);
  });

  it("reads the pages' links from the repository's top, where their folder is further down in it", async () => {
    const top = repoOf({});
    mkdirSync(join(top, "team"));
    for (const name of [".knowledge", "knowledge", "CODEOWNERS"]) renameSync(join(top, name), join(top, "team", name));
    gitAt(top);
    writeFileSync(join(top, "team/knowledge/words.md"), page({ id: "words", title: "Team scripts deploy, sh" }, "Team scripts deploy sh.\n"));
    writeFileSync(join(top, "team/knowledge/link.md"), page({ id: "link", title: "Link" }, `${"Filler. ".repeat(40)} [it](../scripts/deploy.sh)\n`));
    expect((await both(service(join(top, "team")), "team/scripts/deploy.sh")).agents.found[0]).toBe("link");
  });

  it("leaves out what the gate and the filters do, as for any result", async () => {
    const s = service(repoOf({ ...PAGES, "late.md": [{ id: "late", title: "Late", last_verified: "2025-01-01", ...names("scripts/deploy.sh") }, "Late.\n"] }));
    const { agents } = await both(s, "scripts/deploy.sh");
    expect(agents).toEqual({ found: ["source", "text", "words", "folder"], excluded: ["late"] });
    expect((await both(s, "scripts/deploy.sh", { type: "runbook" })).agents).toEqual({ found: [], excluded: [] });
  });

  it("answers agents from a page's verified copy, and people from the page as it is", async () => {
    const { root, cleanup } = makeRepo({ ...INDEX, "knowledge/words.md": page({ id: "words", title: "Scripts deploy sh" }), "knowledge/target.md": page({ id: "target", title: "Shipping", status: "draft" }, "Ship it.\n") }, { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n", codeowners: CODEOWNERS });
    cleanups.push(cleanup);
    mkdirSync(join(root, ".knowledge/verified"), { recursive: true });
    writeFileSync(join(root, ".knowledge/verified/target.md"), page({ id: "target", title: "Shipping", ...names("scripts/deploy.sh") }, "Ship it.\n"));
    const { agents, people } = await both(service(root), "scripts/deploy.sh");
    expect([agents.found[0], people.found]).toEqual(["target", ["words"]]);
  });

  it("reads only what the reader is shown: a path that's hidden with a page they can't see names nothing", async () => {
    const root = repoOf({
      "security/keys.md": [{ id: "vault", title: "Vault", acl: "security", owner_team: "security" }, "Unseal it.\n"],
      "words.md": [{ id: "words", title: "Knowledge, security, keys, scripts: unseal sh, md" }, "Knowledge security keys md, scripts unseal sh.\n"],
      // Only in the text of a link to the hidden page, and only as a path that is the hidden page's own.
      "label.md": [{ id: "label", title: "Label" }, `${"Filler. ".repeat(40)} [\`scripts/unseal.sh\`](security/keys.md)\n`],
      "source.md": [{ id: "source", title: "Source", ...names("knowledge/security/keys.md", "acme/other") }, "Filler.\n"],
    });
    const first = async (who: Identity, query: string) => (await both(service(root, who), query)).agents.found[0];
    expect([await first(SECURITY, "scripts/unseal.sh"), await first(LOCAL_IDENTITY, "scripts/unseal.sh")]).toEqual(["label", "words"]);
    expect([await first(SECURITY, "source knowledge/security/keys.md"), await first(LOCAL_IDENTITY, "knowledge/security/keys.md")]).toEqual(["vault", "words"]);
    expect((await both(service(root, SECURITY), "knowledge/security/keys.md")).agents.found.slice(0, 2)).toEqual(["vault", "source"]);
  });

  it("puts at most 25 first by their text", async () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}.md`, [{ id: `p${i}`, title: `P${i}` }, `${"Filler. ".repeat(20 + i)} \`scripts/deploy.sh\`\n`] as [Record<string, unknown>, string]]));
    const s = service(repoOf({ ...PAGES, ...many }));
    const { people } = await both(s, "scripts/deploy.sh");
    // The page that says the most of its words comes after them, and before those left.
    expect([people.found.indexOf("source"), people.found.indexOf("words"), people.found.length]).toEqual([0, 26, 34]);
  });

  it("looks at pages that can be cited before the others, so that thirty drafts don't take their places", async () => {
    // Each draft says more of the path's words than the page that's verified.
    const drafts = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`d${i}.md`, [{ id: `d${i}`, title: `D${i}`, status: "draft" }, "Scripts deploy: `scripts/deploy.sh`\n"] as [Record<string, unknown>, string]]));
    const s = service(repoOf({ "words.md": PAGES["words.md"], "text.md": PAGES["text.md"], ...drafts }));
    const { agents, people } = await both(s, "scripts/deploy.sh");
    expect([agents.found, people.found]).toEqual([["text", "words"], ["text", "words"]]);
    expect(agents.excluded).toHaveLength(5);
  });

  it("puts a page about one time after the others that name it in their text", async () => {
    const text = "Scripts deploy: `scripts/deploy.sh`\n";
    const s = service(repoOf({ "words.md": PAGES["words.md"], "text.md": PAGES["text.md"], "adr.md": [{ id: "adr", title: "Scripts", type: "adr" }, text], "postmortems/may.md": [{ id: "may", title: "May" }, text], "adr-2.md": [{ id: "adr-2", title: "Two", type: "adr", ...names("scripts/deploy.sh") }, "Two.\n"] }));
    const { agents, people } = await both(s, "scripts/deploy.sh");
    expect(agents.found).toEqual(["adr-2", "text", "adr", "may", "words"]);
    expect(people.found).toEqual(agents.found);
  });

  it("reads at most 100 pages for it, and none for a pattern or a word still being typed", async () => {
    // Each could name it, by a step back, and once parsed doesn't.
    const others = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`o${i}.md`, [{ id: `o${i}`, title: "Scripts" }, "Deploy scripts: `other/x/../deploy.sh`\n\n* It's how we deploy.\n"] as [Record<string, unknown>, string]]));
    const first = async (n: number) => (await both(service(repoOf({ "text.md": PAGES["text.md"], ...others(n) })), "scripts/deploy.sh")).agents.found[0];
    expect(await first(99)).toBe("text");
    expect(await first(100)).not.toBe("text");
    const s = service(repoOf(others(40)));
    const parsed = async (query: string) => {
      vi.mocked(candidatesIn).mockClear();
      await s.search({ query });
      return vi.mocked(candidatesIn).mock.calls.length;
    };
    expect(await parsed("scripts/deploy.sh")).toBe(40);
    for (const asked of ["docs/*", "scripts/*.sh", "scripts/deploy?.sh", "deploy.", "scripts/deploy.."]) expect(await parsed(asked), asked).toBe(0);
  });

  it("counts none that the reader can't see, or a filter leaves out, among the 25", async () => {
    // Every word of this path is too common to be looked for, so no page is a hit: they're read in the order of their paths.
    const naming = (id: string, fm: Record<string, unknown>) => [{ id, title: id, ...fm }, "`do/it.on`\n"] as [Record<string, unknown>, string];
    const many = (fm: Record<string, unknown>) => Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`${fm.acl ? "security/" : ""}a${i}.md`, naming(`a${i}`, fm)]));
    const last = { "z.md": naming("last", { type: "runbook" }) };
    expect(await both(service(repoOf({ ...many({ acl: "security", owner_team: "security" }), ...last })), "do/it.on")).toEqual(same({ found: ["last"], excluded: [] }));
    expect(await both(service(repoOf({ ...many({}), ...last })), "do/it.on", { type: "runbook" })).toEqual(same({ found: ["last"], excluded: [] }));
  });
});

// The same pages three times: with hidden ones made to change an answer, with as many hidden ones that can't
// (as long, so that every score is the same), and with none.
describe("a hidden page", () => {
  const NAMES = ["DiskFull", "KubePodCrashLooping", "HTTPErrorRateHigh", "Kafka2ConsumerLag"];
  const WORDS = "disk full kube pod crash looping http error rate high kafka2 consumer lag node queue restart drain volume".split(" ");
  const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const some = (r: Rng, n: number) => Array.from({ length: n }, () => pick(r, WORDS)).join(" ");

  const FILES = ["ops/drain.sh", "ops/restart.sh"];
  /** `sources` naming one of FILES: no word of them is in the index, so a hidden page's changes no score by itself. */
  const describing = (r: Rng) => ({ sources: [{ repo: "acme/shop", path: pick(r, FILES), commit: "a".repeat(40) }] });

  /** A page's file, from what the three share and what differs. */
  const file = (id: string, words: string, more: Record<string, unknown> = {}) => page({ id, title: `Page ${words.split(" ")[0]}`, ...more }, `${words}\n`);

  function worlds(r: Rng) {
    const paths = ["runbooks/disk.md", "runbooks/pods.md", "guides/lag.md", "disk.md", "http/errors.md"];
    const visible: Record<string, string> = {};
    paths.forEach((path, i) => {
      const state = pick(r, [{}, {}, { status: "draft" }, { last_verified: "2025-01-01" }, { type: "runbook" }]);
      const text = `${some(r, 6)} ${r() < 0.2 ? pick(r, NAMES) : some(r, 1)}${r() < 0.3 ? ` \`${pick(r, FILES)}\`` : ""}`;
      visible[`knowledge/${path}`] = file(`p${i}`, text, { ...state, ...(r() < 0.3 ? describing(r) : {}) });
    });
    const text = Object.values(visible).join("\n");
    const absent = NAMES.filter((name) => !text.includes(name));
    const [tricky, plain]: Record<string, string>[] = [{}, {}];
    const from = Math.floor(r() * paths.length);
    for (let i = 0; i < 4; i++) {
      const path = paths[(from + i) % paths.length]!; // each its own, so that none is written over another
      const words = some(r, 5);
      // One that takes a visible page's route, or its path on a branch cut one name later; or an address of its own.
      const [at, slug] = pick(r, [[`security/s${i}.md`, `/${path.replace(/\.md$/, "")}`], [`knowledge/${path}`, `/s/${i}`], [`a-${i}.md`, `/s/${i}`]] as const);
      const broken = r() < 0.25;
      const hidden = (name: string, slug: string, more = {}) => (broken ? `---\ntitle: Broken\nslug: ${slug}\n---\n${name}\n` : file(`h${i}`, `${words} ${name}`, { acl: "security", owner_team: "security", slug, ...more }));
      tricky![`knowledge/${at}`] = hidden(absent.length ? pick(r, absent) : "zzyzx", slug, describing(r));
      plain![`knowledge/zz/n${i}.md`] = hidden("zzyzx", `/zz/${i}`);
    }
    return { paths, visible, tricky: tricky!, plain: plain! };
  }

  /** What's asked: names, addresses of pages that show, are hidden or aren't there, and words. */
  function queryOf(r: Rng, paths: string[]): string {
    const path = pick(r, [...paths, "security/s0.md", "a-1.md", "gone.md"]);
    const route = path.replace(/\.md$/, "");
    const address = pick(r, [
      path,
      `knowledge/${path}`,
      `https://github.com/acme/knowledge/blob/main/knowledge/${path}`,
      `https://github.com/acme/knowledge/blob/topic/knowledge/knowledge/${path}`,
      `https://docs.example.com/docs/${route}`,
      `https://kb.example.com/p/${pick(r, ["p0", "p3", "h0", "h2", "nosuch"])}`,
      ...FILES,
    ]);
    const name = pick(r, NAMES);
    return pick(r, [name, `${name} `, name.slice(0, -2), `${some(r, 1)} ${name}`, `"${name}" ${some(r, 1)}`, address, `${name} ${address}`, `${some(r, 2)} (${address})`]);
  }

  it("changes no answer, for a name, an address or a file's path", async () => {
    const seen = { whole: 0, apart: 0, first: 0, described: 0 };
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      const { paths, visible, tricky, plain } = worlds(r);
      const at = (files: Record<string, string>) => {
        const { root, cleanup } = makeRepo({ ...INDEX, ...visible, ...files }, { config: CONFIG, codeowners: CODEOWNERS });
        cleanups.push(cleanup);
        return service(root);
      };
      const [made, control, without] = [at(tricky), at(plain), at({})];
      for (let n = 0; n < 12; n++) {
        const query = queryOf(r, paths);
        const filters = pick(r, [{}, {}, { type: "runbook" as const }, { include_stale: true }]);
        const why = `seed ${seed}: ${JSON.stringify({ query, filters })}`;
        for (const ask of [(s: KnowledgeService) => s.search({ query, ...filters }), (s: KnowledgeService) => s.uiSearch({ query, ...filters })]) {
          // Every word of the answer, scores and order too, beside hidden pages that can't change it.
          const answer = await ask(made);
          expect(answer, why).toEqual(await ask(control));
          // And with none: the same pages. (Their order may differ, as it always could: IDF counts every page.)
          const pages = (a: typeof answer) => ({ found: a.results.map((x) => x.id).sort(), excluded: a.excluded.map((x) => x.id).sort() });
          expect(pages(answer), why).toEqual(pages(await ask(without)));
          if (FILES.some((f) => query.includes(f)) && answer.results.length) seen.described++;
          else if (query.includes("/") && answer.results.length) seen.first++;
          else if (/[a-z][A-Z]/.test(query) && answer.results.length) Object.values(visible).some((text) => text.includes(query.trim())) ? seen.whole++ : seen.apart++;
        }
      }
    }
    // The cases it's for were there.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(20);
  }, 300_000);
});
