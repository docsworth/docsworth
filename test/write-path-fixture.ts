import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient, type FetchLike } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { KnowledgeService } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW } from "./helpers.js";

// The write path's tests (moves, attachments, PR updates): the acme example on a fake GitHub,
// with `extra` files in both the checkout and main, and a service per token.

export const DEPLOY = "knowledge/runbooks/deploy-production.md";

export function writePathFixture(extra: Record<string, string> = {}) {
  const acme = acmeOnGitHub();
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), content);
  }
  const gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      bob: { login: "bob", teams: ["platform"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
    },
    acme.root,
  );
  const service = (token: string, fetch: FetchLike = gh.fetch) =>
    new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch, sleep: async () => {} })), () => NOW);
  /** Set a file on main and in the checkout alike, so the page still matches. */
  const both = (path: string, content: string) => {
    gh.push("main", path, content);
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), content);
  };
  return { gh, root: acme.root, service, both, cleanup: acme.cleanup };
}
