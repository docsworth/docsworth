import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { stringify } from "yaml";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { resetDraftPrPages } from "../src/core/draft-taken.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { forgetPrFiles, KnowledgeService } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// The example with collections: folders whose pages have fields. `INCIDENTS` is the one people read about in
// the README; `world` makes random ones, for what must hold whatever a team declares.

/** A collection as the config has it. */
export interface Declared {
  folder: string;
  fields: Record<string, { type: string; options?: (string | number)[] }>;
  sort?: string;
  group?: string;
}

export const INCIDENTS: Declared = {
  folder: "incidents",
  fields: { severity: { type: "select", options: ["sev1", "sev2", "sev3"] }, started: { type: "date" }, services: { type: "list" }, minutes: { type: "number" }, reviewed: { type: "checkbox" }, cause: { type: "text" } },
  sort: "-started",
  group: "severity",
};

const incident = (id: string, title: string, fields: Record<string, unknown> | null, more: Record<string, unknown> = {}, body = "## What happened\n\nIt went down.\n") =>
  page({ id, title, type: "guide", owner_team: "devex", ...more, ...(fields ? { fields } : {}) }, body);

/** Its pages: two of a team's own, one with nothing filled in, and one with values that aren't what the config says. */
export const INCIDENT_PAGES: Record<string, string> = {
  "knowledge/incidents/index.md": page({ id: "incidents", title: "Incidents", owner_team: "devex" }, "What went wrong, and when.\n"),
  "knowledge/incidents/queue-stuck.md": incident("in-queue-stuck", "The payout queue stuck", { severity: "sev1", started: "2026-10-12", services: ["payments", "ledger"], minutes: 95, reviewed: true, cause: "A poison message" }),
  "knowledge/incidents/slow-login.md": incident("in-slow-login", "Slow logins", { severity: "sev3", started: "2026-09-02", services: ["web"], minutes: 20, reviewed: false }),
  "knowledge/incidents/db-failover.md": incident("in-db-failover", "The database failed over", { severity: "sev1", started: "2026-08-30", minutes: 7.5 }),
  "knowledge/incidents/unsorted.md": incident("in-unsorted", "Not written up yet", null, { status: "draft" }),
  "knowledge/incidents/odd.md": incident("in-odd", "An odd one", { severity: "sev9", started: "last week", services: "payments", minutes: "an hour", reviewed: "maybe", cause: ["a", "b"], colour: "red" }),
  "knowledge/incidents/leaked-key.md": incident("in-leaked-key", "A leaked key", { severity: "sev2", started: "2026-10-20", services: ["vault"], cause: "A key in a log" }, { acl: "security", owner_team: "security" }),
};

export function addFiles(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

export function declare(root: string, collections: readonly Declared[]): void {
  const config = join(root, ".knowledge/config.yaml");
  const before = readFileSync(config, "utf8").replace(/\ncollections:\n[^]*$/, "\n");
  writeFileSync(config, collections.length ? `${before.trimEnd()}\n${stringify({ collections })}` : before);
}

/** The example with incidents, on GitHub or in a folder. */
export function acmeWithIncidents({ github = false, files = {}, collections = [INCIDENTS] }: { github?: boolean; files?: Record<string, string>; collections?: Declared[] } = {}) {
  const acme = github ? acmeOnGitHub() : copyAcme();
  addFiles(acme.root, { ...INCIDENT_PAGES, ...files });
  declare(acme.root, collections);
  return acme;
}

export const reader = (login: string, teams: string[], mode: "local" | "github" = "github"): Identity => ({ mode, login, teams: new Set(teams), repoAccess: true, canWrite: true });
export const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: ReadonlySet<string> }).tainted].sort();
export const refusal = (p: Promise<unknown>) => p.then((ok) => { throw new Error(`it wasn't refused: ${JSON.stringify(ok).slice(0, 400)}`); }, (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));

/** An answer as text, with what differs between two runs of the same call taken out: commits, comments' ids, and the names of branches. */
export const plain = (v: unknown) =>
  JSON.stringify(v, null, 1)
    .replace(/"content": "([A-Za-z0-9+/=]{40,})"/g, (_, b: string) => `"content": ${JSON.stringify(Buffer.from(b, "base64").toString("utf8"))}`)
    .replace(/[0-9a-f]{12,64}|(?<="commit": ")[0-9a-f]{7}(?=")/g, "H")
    .replace(/\d{8}T\d{6}-[0-9a-f]{6}/g, "H");

/** The example's tools as `who` calls them from the web app, over MCP: on a fake GitHub, or in the folder. */
export async function toolsFor(root: string, who: Identity) {
  resetDraftPrPages();
  forgetPrFiles();
  const gh = who.mode === "github" ? new FakeGitHub("acme/knowledge", "acme", { [who.login!]: { login: who.login!, teams: [...who.teams], push: true } }, root) : null;
  const identity = gh ? new IdentityProvider(loadConfig(root), new GitHubClient(who.login!, { fetch: gh.fetch, sleep: async () => {} })) : fixedIdentity(who);
  const service = new KnowledgeService(root, identity, () => NOW);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service, { who, surface: "http" }).connect(serverSide);
  const client = new Client({ name: "docsworth-web", version: "0" });
  await client.connect(clientSide);
  return {
    service,
    gh,
    client,
    call: async (name: string, args: Record<string, unknown>) => {
      const from = gh?.requests.length ?? 0;
      const r = await client.callTool({ name, arguments: args });
      return { error: Boolean(r.isError), data: r.structuredContent as Record<string, any>, said: plain(r), asked: plain(gh?.requests.slice(from) ?? []) };
    },
    close: () => (void client.close(), service.close()),
  };
}
