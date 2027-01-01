import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService } from "../src/core/service.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

// What agents are given over stdio: the tools, with their descriptions and arguments, and what the
// reading ones answer on the example, by hash. The web app's own tools and views are built beside
// them, on the same service, and may not change them. A hash here changes only in a PR that means to
// change what agents see, and says so. (`search` has its own: agent-search-unchanged.test.ts.) The tools'
// were last changed in their words alone: which tool to use, every top-level argument described, no PR promised in a
// folder, a pending page rewritten from its `draft_content`, and a folder's `verify` said to write nothing and
// when it's refused; and since then by three arguments, `draft_page`'s `supersedes`, the files a page describes (its
// `sources`, and `propose_edit`'s `frontmatter.sources`), then `propose_edit`'s `frontmatter.supersedes`, then where its truth lives
// (`source_of_truth`, in both), then a file named without its `repo`, which is one of the knowledge repository's own beside
// its pages; by a ninth tool, `report_problem`, with every other's words as they were; by the words of those two `sources`, which can be a folder; by a collection's
// `fields`, an argument of `list`, of `draft_page` and of `propose_edit`'s `frontmatter`, where a team keeps some; by the words of `draft_page`'s `body`, which
// say how to open a page and to keep it short; and last by those of `propose_edit`'s `pr_number`, which takes a new `body` for a page just drafted. No
// words moved when `read`, `list` and `stale` said how long an answer Claude Code may pass on whole (its `_meta`). These answers didn't move then. They
// moved once since, in `read` of the example's retired page alone, which now says what replaced it (`superseded_by`
// and its note: superseded.test.ts). What `read`,
// `search` and `list` add for a page changed since it was verified is in changed-since-answers.test.ts, and what `read`
// adds where a problem is reported in problem-reports.test.ts.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const SECURITY: Identity = { mode: "local", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };

async function agent(github: boolean, who: Identity) {
  const acme = github ? acmeOnGitHub() : copyAcme();
  cleanups.push(acme.cleanup);
  const service = new KnowledgeService(acme.root, fixedIdentity(who), () => NOW);
  cleanups.push(() => service.close());
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service).connect(serverSide);
  const client = new Client({ name: "agents-test", version: "0" });
  await client.connect(clientSide);
  cleanups.push(() => void client.close());
  return client;
}

/** Every folder, page and list an agent can read on the example, each answer whole. */
async function reads(client: Client): Promise<unknown[]> {
  const ask = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as { structuredContent?: { pages?: { id: string }[]; index?: { id: string } | null; dirs?: string[] } };
  const answers: unknown[] = [];
  const folders = ["."];
  for (let i = 0; i < folders.length; i++) {
    const r = await ask("list", { path: folders[i]! });
    answers.push(r);
    folders.push(...(r.structuredContent?.dirs ?? []));
    for (const p of [r.structuredContent?.index, ...(r.structuredContent?.pages ?? [])]) if (p) answers.push(await ask("read", { id: p.id }), await ask("read", { id: p.id, include_stale: true }));
  }
  answers.push(await ask("list", { path: "security" }), await ask("list", { path: "never-was" }), await ask("list", { type: "runbook" }), await ask("stale"), await ask("read", { id: "pol-secrets" }), await ask("read", { id: "never-was" }));
  return answers;
}

describe("what agents are given", () => {
  it("the tools, their descriptions and their arguments are as they were", async () => {
    expect({ github: sha(await (await agent(true, LOCAL_IDENTITY)).listTools()), local: sha(await (await agent(false, LOCAL_IDENTITY)).listTools()) }).toEqual({
      github: "0fd10e1c5295f14b9cad887f7c8fa567ad8fff102e67463d956fefeef6ca1f26",
      local: "403e87c58bfa54ba8683167ad0e9e98c742ae6f048b1d5739ba575a96ff9d493",
    });
  });

  it("`search` and `read` are described in the words the published benchmark was measured on", async () => {
    const { tools } = await (await agent(true, LOCAL_IDENTITY)).listTools();
    // All an agent is shown of each. `_meta` is the app's to read: how long an answer it passes on whole (LONG_RESULT).
    const of = (name: string) => {
      const { _meta, ...shown } = tools.find((t) => t.name === name)!;
      return shown;
    };
    expect(tools.filter((t) => t._meta).map((t) => [t.name, t._meta])).toEqual(["read", "list", "stale"].map((name) => [name, { "anthropic/maxResultSizeChars": 200_000 }]));
    expect(["search", "read"].map((name) => sha(of(name)))).toEqual(["4c305415e9c19eb64f56e81f5d164a469fced1a40bd89a17abfca0994998656b", "7e11026b0b41ed32f0ca18734065af7a9b7ee4dc49f63d4bb323b4ce669ec9ea"]);
  });

  it("list, read and stale answer as they did, for a reader on no team and one on security", async () => {
    const answers = { none: await reads(await agent(true, LOCAL_IDENTITY)), security: await reads(await agent(true, SECURITY)) };
    // It read the example, not a row of refusals.
    expect(answers.none.length).toBeGreaterThan(40);
    expect(answers.security.length).toBeGreaterThan(answers.none.length);
    expect({ none: sha(answers.none), security: sha(answers.security) }).toEqual({
      none: "8fca3dfabb95c74b53451e1f19889baaedd94b531cdf371c4237ec5039a904b0",
      security: "17c7e2574341182c8c25cca65761804b2aaa05874b54a73a4f69e8c83d64bbc3",
    });
  });
});
