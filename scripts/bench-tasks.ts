// The overview's open tasks (`ui_tasks`) on 3,000 pages, through KnowledgeService as the web app
// asks: a first call and "Look further" until no page is left unread, for a reader on three teams
// (a redaction a team), then one more, all of it kept. Holds each call to a second of this
// thread's CPU, so other work on the machine doesn't count. Exits 1 past the budget.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService } from "../src/core/service.js";

const PAGES = Number(process.env.PAGES ?? 3000);
const BUDGET_MS = 1000;
const TEAMS = ["platform", "payments", "security"];
const NOW = new Date("2026-11-02T00:00:00Z");

let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const vocab = "deploy rollback canary ledger refund webhook incident escalation certificate rotation backup restore latency alert queue replica shard migration index cache".split(" ");
const words = (n: number) => Array.from({ length: n }, () => vocab[Math.floor(rand() * vocab.length)]).join(" ");
/** Page `i`: about 5 KB of prose, links and code, with a checklist on two pages in three. */
function body(i: number): string {
  const section = (n: number) => {
    const to = Math.floor(rand() * PAGES);
    const list = i % 3 === 0 ? "" : Array.from({ length: 5 }, (_, t) => `- [${rand() < 0.5 ? "x" : " "}] ${words(9)}${t ? "" : ` [see](../area-${to % 50}/page-${to}.md)`}\n`).join("");
    return `## Part ${n}\n\n${words(90)} [${words(3)}](../area-${to % 50}/page-${to}.md) ${words(20)}\n\n${list}\n\`\`\`bash\n${words(8)}\n\`\`\`\n\n`;
  };
  return `# Page ${i}\n\n${words(60)}\n\n${Array.from({ length: 5 }, (_, n) => section(n)).join("")}`;
}

const root = mkdtempSync(join(tmpdir(), "docsworth-bench-tasks-"));
try {
  mkdirSync(join(root, ".knowledge"), { recursive: true });
  writeFileSync(join(root, ".knowledge/config.yaml"), "format: 1\ngithub:\n  org: acme\n");
  writeFileSync(join(root, "CODEOWNERS"), "/knowledge/ @acme/platform\n");
  let chars = 0;
  for (let i = 0; i < PAGES; i++) {
    const dir = join(root, "knowledge", `area-${i % 50}`);
    mkdirSync(dir, { recursive: true });
    const text = body(i);
    chars += text.length;
    writeFileSync(
      join(dir, `page-${i}.md`),
      `---\ntitle: Page ${i}\nid: page-${i}\ntype: guide\nstatus: canonical\nowner_team: platform\nlast_verified: 2026-10-01\nreview_every: 90d\nacl: ${i % 10 ? "internal" : [...TEAMS, "sre"][(i / 10) % 4]}\n---\n${text}`,
    );
  }
  const who = { ...LOCAL_IDENTITY, teams: new Set(TEAMS) };
  const svc = new KnowledgeService(root, { get: async () => who, fresh: async () => who, github: null }, () => NOW);
  await svc.uiFilters(); // The folder's dates are looked up once a load, by whichever list asks first.

  const times: number[] = [];
  const ask = async () => {
    const before = process.cpuUsage();
    const answer = await svc.uiTasks({ limit: 10 });
    const { user, system } = process.cpuUsage(before);
    times.push((user + system) / 1000);
    return answer;
  };
  let answer = await ask();
  const first = answer;
  while (answer.unread) answer = await ask();
  const reads = times.length;
  await ask();
  const kept = times.pop()!;
  const most = Math.max(...times);
  if (!first.pages.length || !answer.others) throw new Error("the pages have no tasks to list, or none left out: this measures nothing");
  console.log(
    `${PAGES} pages, ${(chars / 1024 / 1024).toFixed(1)} MB: ${answer.total} listed, ${answer.others} left out; the first call read all but ${first.unread} in ${times[0]!.toFixed(0)} ms of CPU, ${reads} call(s) read them all, at most ${most.toFixed(0)} ms each, ${kept.toFixed(0)} ms once kept; budget ${BUDGET_MS} ms a call → ${most < BUDGET_MS ? "PASS" : "FAIL"}`,
  );
  process.exitCode = most < BUDGET_MS ? 0 : 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
