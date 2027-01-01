import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCoverage } from "../src/core/coverage.js";
import { markVerifiedSince, pageStatus } from "../src/core/gate.js";
import { loadRepo } from "../src/core/repo.js";
import { listDrafts, listStale } from "../src/core/stale.js";
import { ACME, INDEX, makeRepo, NOW, page } from "./helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

/*
 * Hand count of examples/acme as of 2026-11-02 (due_soon_days 14), page by page.
 * "reviewable" excludes deprecated pages; overdue = today > last_verified + review_every. A draft isn't
 * verified, whatever its date says, so it's never in SLA (recounted by hand 2026-12-30: one page, chargeback).
 *
 * devex     index, glossary, onb-backend, onb-on-call(overdue 2026-05-30)        4 pages, 3/4 in SLA
 * payments  svc-payments, svc-ledger(overdue 2026-08-30), refund, webhook, chargeback(draft)
 *                                                                                5 pages, 3/5 in SLA
 * platform  deploy, rollback, tls, scale(overdue 2026-10-30), postgres, hotfix, flush-cdn,
 *           deploy-legacy(deprecated, not reviewable), adr-0001..0003           11 pages, 9/10 in SLA
 * security  pol-secrets, rb-rotate-db-creds                                     2 pages, 2/2 in SLA
 * sre       incident-response, escalation                                       2 pages, 2/2 in SLA
 * total                                                                         24 pages, 19/23 in SLA
 * Every page's CODEOWNERS team matches owner_team: 24/24 owned.
 *
 * This count was done by reading the files, not by running the code; AGENTS.md says
 * the dates and this table move together. It proves the arithmetic only — §4.3's
 * acceptance (within 2% on a design partner's repo) is still open.
 */
const HAND_COUNT = {
  devex: { pages: 4, owned: 4, reviewable: 4, within: 3 },
  payments: { pages: 5, owned: 5, reviewable: 5, within: 3 },
  platform: { pages: 11, owned: 11, reviewable: 10, within: 9 },
  security: { pages: 2, owned: 2, reviewable: 2, within: 2 },
  sre: { pages: 2, owned: 2, reviewable: 2, within: 2 },
  total: { pages: 24, owned: 24, reviewable: 23, within: 19 },
};

describe("coverage: R7 against the hand count", () => {
  const c = computeCoverage(loadRepo(ACME), NOW);
  const rows = Object.fromEntries([...c.teams, c.total].map((r) => [r.team, r]));

  it.each(Object.entries(HAND_COUNT))("%s matches within 2 percentage points", (team, want) => {
    const got = rows[team]!;
    expect(got).toMatchObject({ pages: want.pages, owned: want.owned, reviewable: want.reviewable, within_sla: want.within });
    expect(Math.abs(got.within_sla_pct - (100 * want.within) / want.reviewable)).toBeLessThanOrEqual(2);
    expect(Math.abs(got.owned_pct - (100 * want.owned) / want.pages)).toBeLessThanOrEqual(2);
  });

  it("has no teams beyond the hand count", () => {
    expect(c.teams.map((t) => t.team).sort()).toEqual(["devex", "payments", "platform", "security", "sre"]);
  });
});

describe("coverage: unowned and invalid pages", () => {
  it("counts mismatched owners as unowned and invalid pages as unassigned", () => {
    const repo = makeRepo({
      ...INDEX,
      "knowledge/ok.md": page({ id: "ok" }),
      "knowledge/wrong-team.md": page({ id: "wrong", owner_team: "payments" }),
      "knowledge/broken.md": page({ id: "broken", type: "nope" }),
    });
    cleanups.push(repo.cleanup);
    const c = computeCoverage(repo, NOW);
    expect(c.total).toMatchObject({ pages: 4, owned: 2, within_sla: 3, reviewable: 4 });
    expect(c.teams.find((t) => t.team === "(unassigned)")).toMatchObject({ pages: 1, owned: 0 });
    expect(c.teams.find((t) => t.team === "payments")).toMatchObject({ pages: 1, owned: 0 });
  });
});

describe("coverage: only a canonical page is verified within its review date", () => {
  it("counts a draft as one to review and not as verified, and a deprecated page as neither", () => {
    const repo = makeRepo({
      ...INDEX,
      "knowledge/draft.md": page({ id: "draft", status: "draft" }),
      "knowledge/old.md": page({ id: "old", status: "deprecated" }),
    });
    cleanups.push(repo.cleanup);
    // The three carry one date, inside its review period.
    expect(computeCoverage(repo, NOW).total).toMatchObject({ pages: 3, reviewable: 2, within_sla: 1, within_sla_pct: 50 });
  });
});

describe("stale", () => {
  const repo = loadRepo(ACME);

  it("lists overdue pages oldest-due first, skipping deprecated ones", () => {
    expect(listStale(repo.pages, repo, NOW).map((s) => s.id)).toEqual(["onb-on-call", "svc-ledger", "rb-scale-cluster"]);
  });

  it("filters by owner team", () => {
    expect(listStale(repo.pages, repo, NOW, "platform").map((s) => s.id)).toEqual(["rb-scale-cluster"]);
  });

  it("says how long ago each was due, one day or many", () => {
    const r = makeRepo({
      ...INDEX,
      // Due 2026-11-01 and 2026-10-31: one and two days before NOW.
      "knowledge/one.md": page({ id: "one", last_verified: "2026-08-03" }),
      "knowledge/two.md": page({ id: "two", last_verified: "2026-08-02" }),
    });
    cleanups.push(r.cleanup);
    expect(listStale(r.pages, r, NOW).map((s) => [s.id, s.detail])).toEqual([
      ["two", "due 2026-10-31, 2 days ago"],
      ["one", "due 2026-11-01, 1 day ago"],
    ]);
  });

  it("reports unowned pages", () => {
    const r = makeRepo({ ...INDEX, "knowledge/x.md": page({ id: "x", owner_team: "payments" }) });
    cleanups.push(r.cleanup);
    expect(listStale(r.pages, r, NOW)).toMatchObject([{ id: "x", reason: "unowned" }]);
  });
});

describe("drafts: the verify queue", () => {
  const draftRepo = () => {
    const r = makeRepo({
      ...INDEX,
      // Same content date as `b-old`, so the path decides: a before b.
      "knowledge/a-old.md": page({ id: "a-old", title: "A old", status: "draft", last_verified: "2026-03-01" }),
      "knowledge/b-old.md": page({ id: "b-old", title: "B old", status: "draft", last_verified: "2026-03-01" }),
      "knowledge/new.md": page({ id: "new", title: "New", status: "draft", last_verified: "2026-10-30" }),
      "knowledge/mid.md": page({ id: "mid", title: "Mid", status: "draft", last_verified: "2026-08-10", owner_team: "payments" }),
      "knowledge/canon.md": page({ id: "canon", title: "Canonical", last_verified: "2026-11-01" }),
      "knowledge/old-canon.md": page({ id: "old-canon", title: "Retired", status: "deprecated", last_verified: "2026-11-01" }),
    }, { codeowners: "/knowledge/ @acme/platform\n/knowledge/mid.md @acme/payments\n" });
    cleanups.push(r.cleanup);
    return r;
  };

  it("lists only drafts, newest content first, then by path", () => {
    const r = draftRepo();
    expect(listDrafts(r.pages, r, NOW).map((d) => d.id)).toEqual(["new", "mid", "a-old", "b-old"]);
    // The loader happens to sort by path; the queue mustn't depend on it.
    expect(listDrafts([...r.pages].reverse(), r, NOW).map((d) => d.id)).toEqual(["new", "mid", "a-old", "b-old"]);
  });

  it("filters by owner team", () => {
    const r = draftRepo();
    expect(listDrafts(r.pages, r, NOW, "payments").map((d) => d.id)).toEqual(["mid"]);
  });

  it("gives each draft's content date and SLA state", () => {
    const r = draftRepo();
    // 2026-10-30 + 90d is far off; 2026-08-10 + 90d is 2026-11-08, within the default 14 due_soon_days of NOW; 2026-03-01 + 90d has passed.
    expect(listDrafts(r.pages, r, NOW)).toEqual([
      { id: "new", title: "New", path: "knowledge/new.md", owner_team: "platform", changed: "2026-10-30", sla_state: "fresh" },
      { id: "mid", title: "Mid", path: "knowledge/mid.md", owner_team: "payments", changed: "2026-08-10", sla_state: "due_soon" },
      { id: "a-old", title: "A old", path: "knowledge/a-old.md", owner_team: "platform", changed: "2026-03-01", sla_state: "overdue" },
      { id: "b-old", title: "B old", path: "knowledge/b-old.md", owner_team: "platform", changed: "2026-03-01", sla_state: "overdue" },
    ]);
  });

  it("finds the example's one draft and nothing canonical or deprecated", () => {
    const repo = loadRepo(ACME);
    expect(listDrafts(repo.pages, repo, NOW).map((d) => d.id)).toEqual(["rb-payments-chargeback"]);
  });

  it("prints the queue, and the same as JSON, through the real CLI", () => {
    const r = draftRepo();
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "drafts", r.root, ...args], { encoding: "utf8" });
    const lines = cli().trimEnd().split("\n");
    expect(lines.slice(0, 4)).toEqual([
      "2026-10-30  fresh     @platform  knowledge/new.md    New",
      "2026-08-10  due_soon  @payments  knowledge/mid.md    Mid",
      "2026-03-01  overdue   @platform  knowledge/a-old.md  A old",
      "2026-03-01  overdue   @platform  knowledge/b-old.md  B old",
    ]);
    expect(lines.slice(4)).toEqual(["", "4 drafts. A team verifies a page once it has read it: docsworth verify <path>"]);
    expect(JSON.parse(cli("--json"))).toEqual(listDrafts(r.pages, r, NOW));
    expect(cli("--owner-team", "payments").trimEnd().split("\n")[0]).toBe("2026-08-10  due_soon  @payments  knowledge/mid.md  Mid");
    // One path as long as an imported wiki's keeps its own title at its end, and moves the others' no further than a screen has room for.
    const long = `knowledge/${"deep/".repeat(24)}page.md`;
    mkdirSync(join(r.root, dirname(long)), { recursive: true });
    writeFileSync(join(r.root, long), page({ id: "page", title: "Deep", status: "draft", last_verified: "2026-10-31" }));
    const wide = cli().split("\n");
    expect(wide[0]).toBe(`2026-10-31  fresh     @platform  ${long}  Deep`);
    expect(wide[1]).toBe(`2026-10-30  fresh     @platform  ${"knowledge/new.md".padEnd(60)}  New`);
  });
});

// The pages are read as they are today, so for a day gone by, a page verified since says nothing of how it stood then.
describe("--as-of a day before a page was verified", () => {
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return r;
  };
  const verified = (id: string, last_verified: string, over: Parameters<typeof page>[0] = {}) => page({ id, title: id, owner_team: "platform", last_verified, review_every: "90d", ...over });
  const root = () => {
    const r = makeRepo({
      "knowledge/before.md": verified("rb-before", "2026-08-01"),
      "knowledge/that-day.md": verified("rb-that-day", "2026-08-31"),
      "knowledge/since.md": verified("rb-since", "2026-09-01"),
      "knowledge/draft.md": verified("rb-draft", "2026-10-25", { status: "draft" }),
      "knowledge/retired.md": verified("rb-retired", "2026-10-25", { status: "deprecated" }),
    });
    cleanups.push(r.cleanup);
    return r.root;
  };

  it("coverage doesn't count it as verified, and says once that the pages are today's", () => {
    const dir = root();
    const then = cli("--as-of", "2026-08-31", "coverage", dir, "--json");
    expect(JSON.parse(then.stdout).total).toMatchObject({ pages: 5, owned: 5, reviewable: 4, within_sla: 2 });
    expect(then.stderr).toBe(
      "docsworth: 1 page was verified after 2026-08-31, so it counts as not verified by then. The pages are read as they are today, whatever --as-of says: for that day's own figures, run this on its last commit.\n",
    );
    const now = cli("--as-of", "2026-09-01", "coverage", dir, "--json");
    expect(JSON.parse(now.stdout).total).toMatchObject({ within_sla: 3 });
    expect(now.stderr).toBe("");
  });

  it("reads a date as the schema does: spaces around one make it no later", () => {
    const r = makeRepo({ "knowledge/a.md": verified("rb-a", "2026-08-31 "), "knowledge/b.md": verified("rb-b", " 2026-09-01 ") });
    cleanups.push(r.cleanup);
    expect(r.pages.map((p) => p.last_verified)).toEqual(["2026-08-31 ", " 2026-09-01 "]);
    expect(markVerifiedSince(r, new Date("2026-08-31")).map((p) => p.id)).toEqual(["rb-b"]);
    expect(pageStatus(r.byId.get("rb-b")!, r, new Date("2026-08-31")).gate_reason).toBe("verified since, on 2026-09-01");
  });

  it("stale lists it, with when it was verified, and alerts and the gate say the same; a draft was never verified, so nothing is said of one", () => {
    const dir = root();
    const r = cli("--as-of", "2026-08-31", "stale", dir, "--no-sources");
    expect(r.stdout).toMatch(/^unverified rb-since +@platform +verified since, on 2026-09-01$/m);
    expect(r.stdout).toContain("1 stale or unowned pages");
    expect(r.stdout).not.toContain("rb-draft");
    expect(r.stderr).toContain("1 page was verified after 2026-08-31");
    const repo = loadRepo(dir);
    expect(markVerifiedSince(repo, new Date("2026-08-31")).map((p) => p.id)).toEqual(["rb-since"]);
    const since = repo.byId.get("rb-since")!;
    expect(pageStatus(since, repo, new Date("2026-08-31"))).toMatchObject({ citable: false, gate_reason: "verified since, on 2026-09-01", sla: { state: "unverified", due: null } });
    // Nothing that reads the pages without asking about a day marks one: a date a day ahead of UTC still counts.
    expect(pageStatus(loadRepo(dir).byId.get("rb-since")!, repo, new Date("2026-08-31")).citable).toBe(true);
    writeFileSync(join(dir, "rules.yml"), "groups:\n  - name: g\n    rules:\n      - alert: Since\n        expr: up == 0\n        annotations:\n          runbook_url: knowledge/since.md\n");
    expect(cli("--as-of", "2026-08-31", "alerts", join(dir, "rules.yml"), "--dir", dir).stdout).toContain("knowledge/since.md: verified since, on 2026-09-01, @platform");
  });
});
