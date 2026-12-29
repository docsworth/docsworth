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
// when it's refused; and since then by one argument, `draft_page`'s `supersedes`. These answers didn't move then. They
// moved once since, in `read` of the example's retired page alone, which now says what replaced it (`superseded_by`
// and its note: superseded.test.ts). What `read`,
// `search` and `list` add for a page changed since it was verified is in changed-since-answers.test.ts.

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
      github: "d21841bf8e9287a91ccb0489ffd08bd06ffb0490e6a7a1b0d84f4c71f109cbaf",
      local: "a6c641f9f37d4aaa5f15441d555609453721c9514c42a3a86c989431537b2dfd",
    });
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
