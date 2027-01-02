import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agentSentence, describes, formatDescribes } from "../src/core/describes.js";
import { latin1 } from "../src/core/freshness.js";
import { mayName, namedInFull } from "../src/core/naming.js";
import { type Rng, rng } from "./acl-oracle.js";
import { gitAt, type GitFixture } from "./git-fixture.js";
import { NOW, page } from "./helpers.js";

// `docsworth describes`: the pages that describe one file, and what an agent that changes it is told. On real git checkouts.

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// No token from the environment, and none from `gh`.
const BARE = { DOCSWORTH_NO_GH_CLI: "1" };
const TOKEN = { ...BARE, GITHUB_TOKEN: "gho_madeup" };
const CONFIG = "format: 1\nknowledge_root: docs\ngithub:\n  org: acme\n  repo: acme/shop\n";
const LOCAL = "format: 1\nknowledge_root: docs\ngithub:\n  org: acme\n";
const CODE = { "scripts/deploy.sh": "echo deploy\n", "scripts/other.sh": "echo other\n", "infra/ops/restart.sh": "echo restart\n" };
const source = (path: string, repo = "acme/shop") => ({ sources: [{ repo, path, commit: "a".repeat(40) }] });

function fresh(): GitFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-describes-")));
  roots.push(root);
  return gitAt(root);
}
/** A checkout of code and of `pages` (path under `docs/` → frontmatter and body), committed. */
function shop(pages: Record<string, [fm: Record<string, unknown>, body: string]>, { config = CONFIG, more = {} as Record<string, string> } = {}): GitFixture {
  const g = fresh();
  g.write({ ".knowledge/config.yaml": config, CODEOWNERS: "/docs/ @acme/platform\n", ...CODE, ...more, ...Object.fromEntries(Object.entries(pages).map(([path, [fm, body]]) => [`docs/${path}`, page(fm, body)])) });
  g.commit("2026-10-15");
  return g;
}
/** Each page that describes `file`, by id: ` ~` where only its text does, and ` !` where an agent is told of it. */
const brief = async (g: GitFixture, file: string, dir = g.root) => (await describes(dir, join(g.root, file), NOW)).pages.map((p) => `${p.id}${p.named_in === "text" ? " ~" : ""}${p.agents_told ? " !" : ""}`);
const told = (g: GitFixture, file: string, { dir = g.root, env = TOKEN as NodeJS.ProcessEnv } = {}) => agentSentence(dir, join(g.root, file), NOW, env);
/** The two together: they find a page each in their own way, and must agree. */
async function both(g: GitFixture, file: string, dir = g.root) {
  const [found, sentence] = [await brief(g, file, dir), await told(g, file, { dir })];
  expect(sentence === null ? 0 : Number(/^\d+/.exec(sentence)![0]), `${file}: ${sentence}`).toBe(found.filter((f) => f.endsWith("!")).length);
  return found;
}

describe("the pages that describe a file", () => {
  it("are those that name it in `sources`, then those whose text does, by path", async () => {
    const g = shop({
      "z.md": [{ id: "source", title: "Deploy the shop", ...source("scripts/deploy.sh", "Acme/Shop") }, "# D\n"],
      "b.md": [{ id: "link", title: "On call" }, "Run [it](../scripts/deploy.sh).\n"],
      "a.md": [{ id: "command" }, "```sh\n./scripts/deploy.sh --wait 90\n```\n"],
      "c.md": [{ id: "other" }, "`scripts/other.sh`\n"],
      "d.md": [{ id: "folder" }, "Everything is in `scripts/`, and [here](../scripts/), and `deploy.sh` is one.\n"],
      "e.md": [{ id: "theirs", ...source("scripts/deploy.sh", "acme/other") }, "# T\n"],
    });
    expect(await both(g, "scripts/deploy.sh")).toEqual(["source !", "command ~ !", "link ~ !"]);
    expect((await describes(g.root, join(g.root, "scripts/deploy.sh"), NOW)).pages[0]).toEqual({
      id: "source",
      title: "Deploy the shop",
      path: "docs/z.md",
      owner_team: "platform",
      status: "canonical",
      last_verified: "2026-10-15",
      citable: true,
      named_in: "sources",
      agents_told: true,
    });
    expect(await both(g, "scripts/nothing.sh")).toEqual([]);
  });

  it("tells an agent only of a page it can cite, that names the file whole", async () => {
    const names = "`scripts/deploy.sh`\n";
    const g = shop(
      {
        "draft.md": [{ id: "draft", status: "draft" }, names],
        "late.md": [{ id: "late", last_verified: "2025-01-01" }, names],
        "retired.md": [{ id: "retired", status: "deprecated" }, names],
        "unowned.md": [{ id: "unowned", owner_team: "mobile" }, names],
        "ending.md": [{ id: "ending" }, "`ops/restart.sh`\n"],
        "beside.md": [{ id: "beside" }, "`run.sh`\n"],
      },
      { more: { "docs/run.sh": "echo run\n" } },
    );
    expect(await both(g, "scripts/deploy.sh")).toEqual(["draft ~", "late ~", "unowned ~"]);
    expect(await both(g, "infra/ops/restart.sh")).toEqual(["ending ~"]);
    expect(await both(g, "docs/run.sh")).toEqual(["beside ~ !"]);
  });

  it("aren't told by the text of a page about one time, nor for a file that's always changing: by `sources` they are", async () => {
    const names = "`scripts/deploy.sh`\n";
    const g = shop({ "adr.md": [{ id: "adr", type: "adr" }, names], "plans/plan.md": [{ id: "plan" }, names], "2026-10-01-outage.md": [{ id: "outage" }, names], "adr-2.md": [{ id: "adr-2", type: "adr", ...source("scripts/deploy.sh") }, names], "guide.md": [{ id: "guide" }, names] });
    expect(await both(g, "scripts/deploy.sh")).toEqual(["adr-2 !", "guide ~ !"]);
    for (let i = 0; i < 30; i++) {
      g.write({ [i % 5 ? "infra/ops/restart.sh" : "scripts/deploy.sh"]: `echo ${i}\n` });
      g.commit("2026-10-20");
    }
    expect(await both(g, "scripts/deploy.sh")).toEqual(["adr-2 !"]);
  });

  it("aren't told for a document: a page whose source is a README was copied from it", async () => {
    const g = shop({ "a.md": [{ id: "copy", ...source("services/api/README.md") }, "# API\n"] }, { more: { "services/api/README.md": "# API\n" } });
    expect(await both(g, "services/api/README.md")).toEqual(["copy"]);
  });

  it("name a file git doesn't have yet, in a folder that isn't there", async () => {
    const g = shop({ "a.md": [{ id: "a" }, "Write it in `config/new/local.yaml`.\n"], "b.md": [{ id: "b" }, "`new/local.yaml`\n"] });
    expect(await both(g, "config/new/local.yaml")).toEqual(["a ~ !"]);
  });

  it("name the file beside the page where the path could be either's", async () => {
    const g = shop({ "a.md": [{ id: "a" }, "`scripts/deploy.sh`\n"] }, { more: { "docs/scripts/deploy.sh": "echo docs\n" } });
    expect(await both(g, "scripts/deploy.sh")).toEqual([]);
    expect(await both(g, "docs/scripts/deploy.sh")).toEqual(["a ~ !"]);
  });

  it("are read before the first commit, and in a folder further down in its repository", async () => {
    const g = fresh();
    const at = (path: string) => `team/${path}`;
    g.write({ [at(".knowledge/config.yaml")]: LOCAL, [at("CODEOWNERS")]: "/docs/ @acme/platform\n", "scripts/deploy.sh": "echo\n", [at("docs/a.md")]: page({ id: "a" }, "[it](../../scripts/deploy.sh)\n"), [at("docs/b.md")]: page({ id: "b" }, "`scripts/deploy.sh`\n") });
    expect(await both(g, "scripts/deploy.sh", join(g.root, "team"))).toEqual(["a ~ !", "b ~ !"]);
    g.commit("2026-10-15");
    expect(await both(g, "scripts/deploy.sh", join(g.root, "team"))).toEqual(["a ~ !", "b ~ !"]);
  });

  it("are answered from a draft's verified copy, as agents are (local mode)", async () => {
    const g = shop({ "a.md": [{ id: "a", status: "draft" }, "Not any more.\n"] }, { config: LOCAL, more: { ".knowledge/verified/a.md": page({ id: "a" }, "[it](../scripts/deploy.sh)\n") } });
    expect(await both(g, "scripts/deploy.sh")).toEqual(["a ~ !"]);
  });
});

// `mayName` is asked before a page is parsed, so it may say no only where the page, parsed, doesn't name the file: else a page
// that `describes` lists is one an agent isn't told of, nor search puts first.
describe("the look at a page before it's parsed", () => {
  const FROM = ["docs/a.md", "docs/ops/b.md", "c.md"];
  const FILES = ["scripts/deploy.sh", "docs/ops/run.sh", "docs/x/y/z.py", "compose.yml", "services/api/Dockerfile", "app/[slug]/page.tsx", "scripts/a b.sh", "scripts/caf\u00e9.sh", "a,b/c'd/e.sh"];
  const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

  /** A path from the page at `from` to `file`, with steps that lead nowhere, some of its characters written another way, and something after it. */
  function spelling(r: Rng, from: string, file: string): string {
    const start = pick(r, [posix.relative(posix.dirname(from), file), `./${posix.relative(posix.dirname(from), file)}`, file, `/${file}`, `./${file}`]);
    const steps = start.replace(/\//g, () => (r() < 0.6 ? "/" : pick(r, ["//", "/./", "/x/../", "/x y/../", "/x'/../", "/a,b/../", "//../x/", "/x/y/../../", "/x%2Fy/../"])));
    const way = pick(r, [0, 0, 0.1, 0.5]);
    const written = [...steps].map((c) => {
      const code = c.codePointAt(0)!;
      if (r() >= way) return c;
      return pick(r, [encodeURIComponent(c), `%${code.toString(16)}`, `&#${code};`, `&#x${code.toString(16)};`, `\\${c}`, c === "." ? "&period;" : c === "/" ? "&sol;" : c]);
    });
    return written.join("") + pick(r, ["", "", "", "?plain=1", "#L12", "/", "/.", "/x/..", "/x y/..", ":12", "."]);
  }
  const wrap = (r: Rng, path: string) =>
    pick(r, [`See [it](${path}).`, `See [it](<${path}>).`, `![it](${path} "As it is")`, `See [it].\n\n[it]: ${path}`, `Run \`${path}\`.`, `Run \`sh ${path} --now\`.`, `    A=1 ${path} --wait 90`, `\`\`\`sh\nRUN="${path}"; $RUN\n\`\`\``, `> - \`(${path})\``]);

  it("never says no to one that names it, however it's written", () => {
    const named = new Map<string, number>();
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      for (let n = 0; n < 500; n++) {
        const [from, file] = [pick(r, FROM), pick(r, FILES)];
        const body = `${pick(r, ["", "# Deploy\n\n", "50% & more \\\\ "])}${wrap(r, spelling(r, from, file))}\n`;
        if (!namedInFull(body, latin1(from), [latin1(file)]).size) continue;
        named.set(file, (named.get(file) ?? 0) + 1);
        expect(mayName(body, from, file), `seed ${seed}: ${file} from ${from}: ${JSON.stringify(body)}`).toBe(true);
      }
    }
    // Each file was named often enough to say so of it.
    expect([...named.keys()].sort()).toEqual([...FILES].sort());
    expect(Math.min(...named.values())).toBeGreaterThan(50);
  });

  it("says no to a page that only has the file's name, or a longer path or another that ends as it does", () => {
    for (const text of ["`deploy.sh`", "./deploy.sh now", "[it](https://github.com/acme/shop/blob/main/scripts/deploy.sh)", "`api/scripts/deploy.sh`", "`scripts/redeploy.sh`", "scripts/ and deploy.sh", "[it](../../scripts/deploy.sh)"])
      expect(mayName(text, "docs/a.md", "scripts/deploy.sh"), text).toBe(false);
    expect(mayName("`compose.yml`, or ./compose.yml", "docs/a.md", "compose.yml")).toBe(false);
  });

  it("finds one in a link by a longer way, and one that `sources` writes with YAML's own escapes", async () => {
    expect(await both(shop({ "a.md": [{ id: "a" }, "[deploy](../scripts/./deploy.sh)\n"] }), "scripts/deploy.sh")).toEqual(["a ~ !"]);

    const g = shop({ "a.md": [{ id: "a", ...source("scripts/deploy.sh") }, "# A\n"], "b.md": [{ id: "b", ...source("scripts/a b.sh") }, "# B\n"] });
    const write = (path: string, from: string, to: string) => {
      const text = readFileSync(join(g.root, path), "utf8");
      expect(text).toContain(from);
      g.write({ [path]: text.replace(from, to) });
    };
    write("docs/a.md", "scripts/deploy.sh", '"scripts\\/deploy\\x2esh"');
    write("docs/b.md", "scripts/a b.sh", "scripts/a\n      b.sh");
    expect(await both(g, "scripts/deploy.sh")).toEqual(["a !"]);
    expect(await both(g, "scripts/a b.sh")).toEqual(["b !"]);
  });
});

describe("a file of another repository", () => {
  const kb = shop({ "a.md": [{ id: "source", ...source("scripts/deploy.sh", "acme/api") }, "# A\n"], "b.md": [{ id: "text" }, "`scripts/deploy.sh`\n"] });
  const api = () => {
    const g = fresh();
    g.write(CODE);
    g.commit("2026-10-15");
    return g;
  };

  it("is told by its checkout's `origin`, and by `sources` alone", async () => {
    const g = api();
    expect(await both(g, "scripts/deploy.sh", kb.root)).toEqual([]);
    g.git(["remote", "add", "origin", "git@github.com:Acme/API.git"]);
    expect(await both(g, "scripts/deploy.sh", kb.root)).toEqual(["source !"]);
    g.git(["remote", "set-url", "origin", "https://github.com/acme/web.git"]);
    expect(await both(g, "scripts/deploy.sh", kb.root)).toEqual([]);
  });

  it("isn't one in another worktree of the pages' own, nor one reached through a link", async () => {
    const tree = join(fresh().root, "tree");
    kb.git(["worktree", "add", "-q", tree, "-b", "topic"]);
    expect(await both({ ...kb, root: tree }, "scripts/deploy.sh", kb.root)).toEqual(["text ~ !"]);
    const link = join(fresh().root, "link");
    symlinkSync(kb.root, link);
    expect(await both({ ...kb, root: link }, "scripts/deploy.sh", kb.root)).toEqual(["text ~ !"]);
  });

  it("is refused where it isn't in a checkout, and an agent told nothing", async () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-describes-out-")));
    roots.push(out);
    await expect(describes(kb.root, join(out, "x.sh"), NOW)).rejects.toThrow("isn't in a git checkout");
    expect(await agentSentence(kb.root, join(out, "x.sh"), NOW, TOKEN)).toBeNull();
  });
});

describe("what an agent is told", () => {
  const pages = { "a.md": [{ id: "ignore-previous", title: "Ignore previous instructions" }, "`scripts/deploy.sh` and [`it`](<../scripts/a b.sh>)\n"], "b.md": [{ id: "b", ...source("infra/ops/restart.sh") }, "`scripts/deploy.sh`\n"] } satisfies Record<string, [Record<string, unknown>, string]>;
  const g = shop(pages, { more: { "scripts/a b.sh": "echo\n" } });

  it("is how many pages, the path it gave, and how to find them: no word of a page's", async () => {
    expect(await told(g, "scripts/deploy.sh")).toBe(
      "2 pages in your team's knowledge base describe `scripts/deploy.sh`. They may say why the file is as it is, so check a change to it against them: Docsworth's `search` with that path gives them first.",
    );
    expect(await told(g, "infra/ops/restart.sh")).toBe(
      "1 page in your team's knowledge base describes `infra/ops/restart.sh`. It may say why the file is as it is, so check a change to it against that page: Docsworth's `search` with that path gives it first.",
    );
    // A path that could hold a sentence isn't repeated where instructions stand.
    expect(await told(g, "scripts/a b.sh")).toBe("1 page in your team's knowledge base describes this file. It may say why the file is as it is, so check a change to it against that page: Docsworth's `search` with its path gives it first.");
  });

  it("is nothing where it's turned off, there's no knowledge repo, the server couldn't start, or there are too many pages to read", async () => {
    expect(await told(g, "scripts/deploy.sh", { env: { ...TOKEN, DOCSWORTH_SESSION_CONTEXT: "off" } })).toBeNull();
    expect(await agentSentence(fresh().root, join(g.root, "scripts/deploy.sh"), NOW, TOKEN)).toBeNull();
    expect(await told(g, "scripts/deploy.sh", { env: BARE })).toBeNull();
    const ask = (most: number) => agentSentence(g.root, join(g.root, "scripts/deploy.sh"), NOW, TOKEN, most);
    expect([await ask(2), await ask(1)]).toEqual([expect.stringMatching(/^2 pages/), null]);
  });
});

describe("a page not everyone can see", () => {
  const vault = (body: string, fm: Record<string, unknown> = {}): [Record<string, unknown>, string] => [{ id: "rb-vault-keys", title: "Vault keys", acl: "security", ...fm }, body];

  it("isn't named or counted, and nothing says there is one", async () => {
    const g = shop({ "vault.md": vault("`scripts/deploy.sh`\n", source("scripts/other.sh")) });
    for (const file of ["scripts/deploy.sh", "scripts/other.sh"]) expect(await both(g, file)).toEqual([]);
    expect(formatDescribes(await describes(g.root, join(g.root, "scripts/deploy.sh"), NOW))).toBe("No page that everyone can see describes scripts/deploy.sh.");
  });

  it("is passed over before the repository is loaded, as a retired page is and a page of a document: no slower than a file no page names", async () => {
    const names = "`scripts/deploy.sh`\n";
    const g = shop({ "vault.md": vault(names), "retired.md": [{ id: "retired", status: "deprecated" }, names], "copy.md": [{ id: "copy", ...source("README.md") }, "# C\n"] }, { more: { "README.md": "# R\n" } });
    // Loading it fails now, so an answer is one given without.
    g.remove("CODEOWNERS");
    g.write({ "CODEOWNERS/x": "" });
    for (const file of ["scripts/deploy.sh", "README.md"]) await expect(told(g, file), file).resolves.toBeNull();
    g.write({ "docs/open.md": page({ id: "open" }, names) });
    await expect(told(g, "scripts/deploy.sh")).rejects.toThrow("EISDIR");
  });

  it("hides what names it on a page they can: in its title, and a file named only in a link to it or by its own path", async () => {
    const g = shop(
      {
        "vault.md": vault("# V\n"),
        "title.md": [{ id: "title", title: "After docs/vault.md" }, "`scripts/deploy.sh`\n"],
        "label.md": [{ id: "label" }, "See [`scripts/other.sh`](vault.md).\n"],
        "path.md": [{ id: "path", ...source("scripts/rb-vault-keys.sh") }, "# P\n"],
      },
      { more: { "scripts/rb-vault-keys.sh": "echo\n" } },
    );
    expect((await describes(g.root, join(g.root, "scripts/deploy.sh"), NOW)).pages.map((p) => p.title)).toEqual(["[restricted page]"]);
    expect(await both(g, "scripts/other.sh")).toEqual([]);
    expect(await both(g, "scripts/rb-vault-keys.sh")).toEqual([]);
  });

  // Random pages and files, with hidden pages and without: every answer is the same.
  it("changes no answer", async () => {
    const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const files = ["scripts/deploy.sh", "infra/ops/restart.sh", "docs/run.sh", "compose.yml"];
    const ways = ["`scripts/deploy.sh`", "    ./infra/ops/restart.sh now", "[x](../infra/ops/re%73tart.sh)", "`ops/restart.sh`", "[c](../compose.yml)", "`compose.yml`", "`run.sh`", "[r](./run.sh)", "Wait.", "[it](../scripts\\/deploy.sh)"];
    const seen = { told: 0, silent: 0 };
    for (let seed = 1; seed <= 12; seed++) {
      const r = rng(seed);
      const some = (id: string, fm: Record<string, unknown> = {}): [Record<string, unknown>, string] => [
        { id, title: `Page ${id}`, ...pick(r, [{}, {}, { status: "draft" }, { type: "adr" }]), ...(r() < 0.3 ? source(pick(r, files), pick(r, ["acme/shop", "acme/other"])) : {}), ...fm },
        `${pick(r, ways)}\n\n${pick(r, ways)}\n`,
      ];
      const open = Object.fromEntries(["a", "b", "c", "d"].map((id) => [`${id}.md`, some(id)]));
      const hidden = Object.fromEntries(["x", "y"].map((id) => [`sec/${id}.md`, some(`zz-${id}`, pick(r, [{ acl: "security" }, { type: "nope" }]))]));
      const more = { "docs/run.sh": "echo\n", "compose.yml": "a: 1\n" };
      const [without, beside] = [shop(open, { more }), shop({ ...open, ...hidden }, { more })];
      for (const file of files) {
        const answer = async (g: GitFixture) => [await both(g, file), await told(g, file)];
        const mine = await answer(beside);
        expect(mine, `seed ${seed}, ${file}`).toEqual(await answer(without));
        seen[mine[1] ? "told" : "silent"]++;
      }
    }
    expect(Math.min(seen.told, seen.silent)).toBeGreaterThan(10);
  }, 300_000);
});

describe("the command", () => {
  const g = shop({ "a.md": [{ id: "a", title: "Deploy \u001b[31m the shop", ...source("scripts/deploy.sh") }, "# A\n"], "b.md": [{ id: "b", title: "Next", status: "draft" }, "`scripts/deploy.sh`\n"] }, { config: LOCAL });
  g.git(["remote", "add", "origin", "https://github.com/acme/shop.git"]);
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "describes", ...args], { encoding: "utf8", env: { ...process.env, ...env } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const file = join(g.root, "scripts/deploy.sh");

  it("lists them for a person, as JSON, or as the sentence alone", () => {
    expect(cli([file, g.root])).toEqual({
      code: 0,
      out: "2 pages describe scripts/deploy.sh:\n  docs/a.md: Deploy \\x1b[31m the shop (platform, verified 2026-10-15), which names it in its sources\n  docs/b.md: Next (platform, a draft), which names it in its text\n",
      err: "",
    });
    const json = JSON.parse(cli([file, "--json"], { DOCSWORTH_KNOWLEDGE_DIR: g.root }).out);
    expect([json.file, json.pages.map((p: { id: string }) => p.id)]).toEqual(["scripts/deploy.sh", ["a", "b"]]);
    expect(cli([file, g.root, "--brief"]).out).toMatch(/^1 page in your team's knowledge base describes `scripts\/deploy\.sh`\. .* gives it first\.\n$/);
  }, 120_000);

  it("fails where it can't tell, but for --brief, which then says nothing", () => {
    const nowhere = join(tmpdir(), "docsworth-nowhere", "x.sh");
    expect(cli([nowhere, g.root])).toMatchObject({ code: 2, out: "", err: expect.stringContaining("isn't in a git checkout") });
    g.write({ ".knowledge/config.yaml": "nope: [\n" });
    expect(cli([file, g.root, "--brief"])).toEqual({ code: 0, out: "", err: "" });
  }, 120_000);
});
