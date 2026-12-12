import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Identity } from "../src/core/acl.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService } from "../src/core/service.js";
import { copyAcme, fixedIdentity, NOW, page } from "./helpers.js";
import { ALL_SPACES, serveMirror, writeMirror } from "./mirror-helpers.js";

// The agents' `search`, exactly as an agent calls it: through the stdio MCP server, over a
// transport, with what comes back recorded whole. The people-only search (`ui_search`) adds
// prefix, typo and phrase matching; none of it may reach this tool, whose ranking the Legion
// bench measures. `test/agent-search-unchanged.test.ts` holds every case's answer to the one
// recorded from the code before that change (`scripts/agent-search-golden.ts`).

export interface GoldenCase {
  /** sha256 of the tool result's JSON: content, structuredContent and isError. */
  sha256: string;
  /** For reading a failure: the ids it returned (results, excluded, mirrored) and the scores. */
  ids: string[];
  scores: number[];
}

/** Queries that the people-only options would answer differently: prefixes, typos, phrases, stopword endings. */
const SHARED_QUERIES = [
  "deploy",
  "deploy to production Jenkins",
  "depl",
  "deployi",
  "deploying",
  "rollback",
  "roll",
  "rol",
  "rollbak",
  "rollbacks",
  "kube",
  "kuberntes",
  "kubernetes cluster",
  "scale kubernetes cluster nodes",
  "cert",
  "certficate",
  "TLS certificate reissue",
  "chargeback dispute evidence",
  "chargebak",
  "refund",
  "refnud failure",
  "postgre",
  "postgres backup restore",
  "\"deploy to production\"",
  "\"rollback plan\"",
  "\u201cdeploy to production\u201d",
  "\"unclosed phrase",
  "\"the\"",
  "deploy in",
  "how to roll",
  "the",
  "in",
  "a b c",
  "secrets",
  "rotate database credentials",
  "Rotate database",
  "HSM key ceremony",
  "payments",
  "ledger",
  "incident escalation",
  "\"error budget\"",
  "error budge",
  "oncall pager",
  "on-call",
  "runbook",
  "rb-deploy-prod",
  "service:payments",
  "policies",
  "polici",
  "failed",
  "faile",
  "webhook backlog",
  "webhok",
  "idempotency keys",
  "idempotncy",
  "argo rollouts",
  "cdn cache flush",
  "hotfix branch",
  "glossary",
  "onboarding backend engineer",
];

const VARIANTS: Record<string, Record<string, unknown>> = {
  plain: {},
  text: { snippets: "text" },
  stale: { include_stale: true },
  runbook: { type: "runbook" },
  platform: { owner_team: "platform" },
  payments: { applies_to: "service:payments" },
  few: { limit: 3 },
  many: { limit: 25 },
};

const ERRORS: Record<string, Record<string, unknown>> = {
  empty: { query: "" },
  blank: { query: "   " },
  "bad-type": { query: "deploy", type: "nonsense" },
  "limit-26": { query: "deploy", limit: 26 },
  "limit-0": { query: "deploy", limit: 0 },
};

const UNICODE_QUERIES = [
  "\u0130stanbul",
  "istanbul",
  "\u0130stanb",
  "stra\u00dfe",
  "strasse",
  "\u6771\u4eac",
  "\u6771",
  "\u{1F680} launch",
  "launch",
  "cafe\u0301",
  "caf",
  "\"datacenter failover\"",
  "\u00fcber routing",
  "na\u00efve",
];

const MIRROR_QUERIES = ["deploy checklist", "canary rollout", "canary", "payroll key rotation", "ledger reconciliation", "Jenkins", "jenk", "\"canary rollout\""];

let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const VOCAB =
  "deploy deploying deployed rollback rollbacks canary kubernetes postgres ledger refund webhook incident escalation certificate rotation backup restore latency error budget alert queue consumer replica shard migration schema index cache cdn dns balancer ingress secret vault token oncall pager postmortem runbook service owner team review release hotfix feature flag switch quota throttle retry idempotency timeout policies policy failed failing rolling roll".split(
    " ",
  );
const words = (n: number) => Array.from({ length: n }, () => VOCAB[Math.floor(rand() * VOCAB.length)]).join(" ");

/** A repo of `files` in a new temp directory; returns its root. */
function writeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "docsworth-golden-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

const CONFIG = "format: 1\ngithub:\n  org: acme\n";
const CODEOWNERS = "/knowledge/ @acme/platform\n/knowledge/payments/ @acme/payments\n/knowledge/security/ @acme/security\n";

/** 400 seeded pages: types, teams, ACLs, statuses, review dates and tags vary; nothing reads the clock. */
function generated(): string {
  seed = 7;
  const types = ["runbook", "guide", "service", "policy", "adr"];
  const files: Record<string, string> = { ".knowledge/config.yaml": CONFIG, CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }) };
  for (let i = 0; i < 400; i++) {
    const dir = i % 9 === 0 ? "payments" : i % 11 === 0 ? "security" : `area-${i % 12}`;
    const owner = dir === "payments" ? "payments" : dir === "security" ? "security" : "platform";
    const acl = dir === "security" ? "security" : i % 17 === 0 ? "payments" : "internal";
    const fm = {
      id: `gen-${i}`,
      title: words(4),
      type: types[i % types.length],
      status: i % 13 === 0 ? "draft" : i % 29 === 0 ? "deprecated" : "canonical",
      owner_team: owner,
      last_verified: i % 7 === 0 ? "2025-01-01" : "2026-10-01",
      review_every: "90d",
      acl,
      ...(i % 5 === 0 ? { applies_to: ["service:payments"] } : {}),
      ...(i % 3 === 0 ? { description: words(8) } : {}),
    };
    const body = `# ${fm.title}\n\n${words(60)}\n\n## Steps\n\n${words(40)}\n\n## Rollback\n\n${words(30)}\n\n### Steps\n\n${words(20)}\n`;
    files[`knowledge/${dir}/page-${i}.md`] = page(fm, body);
  }
  return writeRepo(files);
}

/** Pages whose words lowercase, fold or segment unusually. Escapes only: no invisible character as itself. */
function unicode(): string {
  const p = (id: string, title: string, body: string) => page({ id, title, owner_team: "platform", last_verified: "2026-10-01", review_every: "90d" }, body);
  return writeRepo({
    ".knowledge/config.yaml": CONFIG,
    CODEOWNERS,
    "knowledge/index.md": page({ id: "index", title: "Index" }),
    "knowledge/istanbul.md": p("istanbul", "\u0130stanbul office network", "The \u0130stanbul office routes through two uplinks. ISTANBUL and istanbul are the same site.\n"),
    "knowledge/strasse.md": p("strasse", "Stra\u00dfe routing table", "Routes for the Stra\u00dfe site; some docs write Strasse. \u00dcber routing and na\u00efve retries.\n"),
    "knowledge/tokyo.md": p("tokyo", "\u6771\u4eac datacenter failover", "Failover from \u6771\u4eac to \u5927\u962a. Datacenter failover takes ten minutes.\n"),
    "knowledge/launch.md": p("launch", "\u{1F680} launch checklist", "Before a \u{1F680} launch, freeze deploys. Launch day runbook.\n"),
    "knowledge/cafe.md": p("cafe", "Cafe\u0301 kiosk", "The cafe\u0301 kiosk (caf\u00e9) runs on the guest network.\n"),
  });
}

type Corpus = { name: string; root: string; who: Identity; queries: string[]; variants: Record<string, Record<string, unknown>> };

/** Every case: its name and the arguments the agent sends. */
async function* corpora(): AsyncGenerator<Corpus> {
  const security: Identity = { ...LOCAL_IDENTITY, teams: new Set(["security"]) };
  const acme = copyAcme();
  try {
    yield { name: "acme", root: acme.root, who: LOCAL_IDENTITY, queries: SHARED_QUERIES, variants: VARIANTS };
    yield { name: "acme-security", root: acme.root, who: security, queries: SHARED_QUERIES, variants: VARIANTS };
  } finally {
    acme.cleanup();
  }
  const mirrored = copyAcme();
  try {
    serveMirror(mirrored.root);
    await writeMirror(mirrored.root, ALL_SPACES);
    const mirrorVariants = { plain: {}, text: { snippets: "text" }, platform: { owner_team: "platform" }, runbook: { type: "runbook" } };
    yield { name: "mirror", root: mirrored.root, who: LOCAL_IDENTITY, queries: MIRROR_QUERIES, variants: mirrorVariants };
    yield { name: "mirror-security", root: mirrored.root, who: security, queries: MIRROR_QUERIES, variants: mirrorVariants };
  } finally {
    mirrored.cleanup();
  }
  const gen = generated();
  try {
    const genVariants = { plain: {}, text: { snippets: "text" }, stale: { include_stale: true }, payments: { applies_to: "service:payments" }, many: { limit: 25 } };
    yield { name: "generated", root: gen, who: LOCAL_IDENTITY, queries: SHARED_QUERIES, variants: genVariants };
    yield { name: "generated-payments", root: gen, who: { ...LOCAL_IDENTITY, teams: new Set(["payments"]) }, queries: SHARED_QUERIES, variants: { plain: {}, stale: { include_stale: true } } };
  } finally {
    rmSync(gen, { recursive: true, force: true });
  }
  const uni = unicode();
  try {
    yield { name: "unicode", root: uni, who: LOCAL_IDENTITY, queries: UNICODE_QUERIES, variants: { plain: {}, text: { snippets: "text" } } };
  } finally {
    rmSync(uni, { recursive: true, force: true });
  }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const idsOf = (sc: Record<string, any> | undefined) =>
  ["results", "excluded", "mirrored"].flatMap((k) => (Array.isArray(sc?.[k]) ? sc![k].map((x: { id: unknown }) => String(x.id)) : []));

/** Runs every case through a real stdio MCP server and returns each answer's digest, by case name. */
export async function runAgentSearchCases(): Promise<Record<string, GoldenCase>> {
  const out: Record<string, GoldenCase> = {};
  for await (const corpus of corpora()) {
    const service = new KnowledgeService(corpus.root, fixedIdentity(corpus.who), () => NOW);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(service, { who: corpus.who });
    await server.connect(serverSide);
    const client = new Client({ name: "agent", version: "1" });
    await client.connect(clientSide);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await client.callTool({ name: "search", arguments: args });
        const sc = r.structuredContent as Record<string, any> | undefined;
        out[name] = {
          sha256: digest({ content: r.content, structuredContent: r.structuredContent ?? null, isError: r.isError ?? false }),
          ids: idsOf(sc),
          scores: Array.isArray(sc?.results) ? sc!.results.map((x: { score: number }) => x.score) : [],
        };
      };
      for (const query of corpus.queries) for (const [variant, extra] of Object.entries(corpus.variants)) await call(`${corpus.name} | ${variant} | ${query}`, { query, ...extra });
      if (corpus.name === "acme") for (const [name, args] of Object.entries(ERRORS)) await call(`${corpus.name} | error | ${name}`, args);
    } finally {
      await client.close();
      service.close();
    }
  }
  return out;
}
