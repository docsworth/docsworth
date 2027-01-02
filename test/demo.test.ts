import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { daysBefore, makeDemo } from "../src/core/demo.js";
import { IdentityProvider } from "../src/core/identity.js";
import { lintRepo } from "../src/core/lint.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService } from "../src/core/service.js";

// The wiki `docsworth demo` makes, on whatever day it's made. What the installed command does with it, and leaves behind, is in
// package.test.ts.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((c) => c()));

/** The demo as made on `day`, and the web app's answers on it that day. */
function demo(day: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-demo-test-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const now = new Date(day);
  const made = makeDemo(dir, now);
  const config = loadConfig(made.root);
  const ui = new KnowledgeService(made.root, IdentityProvider.fromEnv(config, { PATH: process.env.PATH, HOME: dir, ...made.env }, {}, made.root), () => now);
  ui.surface = "http";
  cleanups.push(() => ui.close());
  return { ...made, now, ui, repo: loadRepo(made.root, config, { now }) };
}

describe("the demo", () => {
  // A year on, a leap day, and a minute into a day by UTC: nothing in it goes by the day it was written for.
  it.each(["2026-11-02T12:00:00Z", "2027-01-02T00:01:00Z", "2028-02-29T23:59:00Z"])("made on %s, shows a page whose file changed, one past its review date, and a board", async (day) => {
    const { root, first, now, ui, repo } = demo(day);
    expect(lintRepo(repo, now).errors).toBe(0);
    const today = day.slice(0, 10);
    expect(repo.pages.filter((p) => p.last_verified > today)).toEqual([]);

    // The overview leads to the page; the page says which file, and gives its lines.
    const list = (await ui.uiSourceChanges()) as { pages: { id: string; title: string }[]; unchecked: number };
    expect(list).toMatchObject({ pages: [{ title: first }], unchecked: 0 });
    const { id } = list.pages[0]!;
    expect(await ui.uiSources({ id })).toMatchObject({ sources: [{ path: "deploy/rollback.sh", state: "changed", change: "modified" }] });
    const { before, after } = (await ui.uiSourceChange({ id, source: 0 })) as { before: string; after: string };
    expect(after.split("\n").filter((l) => !before.split("\n").includes(l))).toEqual(["# Jobs kept writing to the new schema during the last rollback.", 'shipyard jobs pause "$service"', 'shipyard jobs resume "$service"']);
    expect(after).toBe(readFileSync(join(root, "deploy/rollback.sh"), "utf8"));
    expect(await ui.uiSinceVerified({ id })).toMatchObject({ files: [{ path: "deploy/rollback.sh", change: "changed", commits: 1 }] });
    // Another names a file that didn't change.
    expect(await ui.uiSources({ id: "rb-deploy-prod" })).toMatchObject({ sources: [{ state: "unchanged" }] });

    // As much past its review date, and due soon, whatever the day: a year on, every page would be.
    const o = (await ui.uiOverview()) as { totals: object; stale: { id: string; reason: string }[] };
    expect(o.totals).toMatchObject({ pages: 28, citable: 23, overdue: 3, due_soon: 2 });
    expect(o.stale.filter((s) => s.reason === "overdue").map((s) => s.id)).toEqual(["onb-on-call", "rb-scale-cluster"]);
    expect(repo.byId.get(id)).toMatchObject({ last_verified: daysBefore(now, 23) });
    expect(repo.byId.get("inc-webhook-delays")).toMatchObject({ last_verified: daysBefore(now, 1), fields: { started: daysBefore(now, 2) } });
    expect(await ui.uiFolder({ path: "incidents" })).toMatchObject({ collection: { group: "state", sort: "-started" } });
  });

  it("says nothing it can't tell: of no page, that its history starts too late or that a file it names is gone", async () => {
    const { ui, repo } = demo("2027-01-02T09:00:00Z");
    for (const { id, acl } of repo.pages.filter((p) => p.acl !== "security")) {
      expect(await ui.uiSinceVerified({ id }), `${id} ${acl}`).not.toHaveProperty("why");
      expect(await ui.uiGone({ id }), id).toMatchObject({ checked: true, files: [] });
    }
  });

  it("is mended as a team would: a line added, then Verify, and nothing is changed since", async () => {
    const { ui } = demo("2027-01-02T09:00:00Z");
    const id = "rb-rollback-deploy";
    await ui.proposeEdit({ id, edits: [{ old: "2. Run `shipyard rollback", new: "2. Run `shipyard jobs pause <service>`.\n3. Run `shipyard rollback" }], reason: "The script does it now" });
    const { version } = (await ui.uiPage({ id })) as { version: string };
    expect(await ui.verify({ id, version })).toMatchObject({ status: "canonical", sources: { repinned: [{ path: "deploy/rollback.sh" }], left: [] } });
    expect(await ui.uiSources({ id })).toMatchObject({ sources: [{ state: "unchanged" }] });
    expect(await ui.uiSourceChanges()).toMatchObject({ total: 0 });
  });

  it("goes by none of the person's git config: no hook, signature or template of theirs", () => {
    const home = mkdtempSync(join(tmpdir(), "docsworth-demo-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    for (const dir of ["hooks", "template/hooks"]) {
      mkdirSync(join(home, dir), { recursive: true });
      const hook = join(home, dir, "reference-transaction");
      writeFileSync(hook, `#!/bin/sh\ntouch '${home}/ran'\nexit 1\n`);
      chmodSync(hook, 0o755);
    }
    const config = join(home, "gitconfig");
    writeFileSync(config, `[core]\n\thooksPath = ${home}/hooks\n\tautocrlf = true\n[init]\n\ttemplateDir = ${home}/template\n\tdefaultBranch = trunk\n[commit]\n\tgpgsign = true\n`);
    const was = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      // The config does what it says: under it, git runs the hook as it makes a repository's first branch.
      spawnSync("git", ["init", "-q", join(home, "control")]);
      rmSync(join(home, "ran"));
      const { root } = demo("2027-01-02T09:00:00Z");
      expect(() => readFileSync(join(home, "ran"))).toThrow(/ENOENT/);
      expect(readFileSync(join(root, "deploy/rollback.sh"), "utf8")).not.toContain("\r");
    } finally {
      if (was === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = was;
    }
  });

  it("says that git was stopped, where a Ctrl-C as it's made stops git too", () => {
    const bin = mkdtempSync(join(tmpdir(), "docsworth-demo-bin-"));
    cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(join(bin, "git"), "#!/bin/sh\nkill -INT $$\n");
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      expect(() => demo("2027-01-02T09:00:00Z")).toThrow("the demo wasn't made: git init was stopped (SIGINT)");
    } finally {
      process.env.PATH = path;
    }
  });

  it("says what's missing where there's no git", () => {
    const path = process.env.PATH;
    process.env.PATH = "/nowhere";
    try {
      expect(() => demo("2027-01-02T09:00:00Z")).toThrow("the demo is a git repository, and there's no git here: install it, then run this again");
    } finally {
      process.env.PATH = path;
    }
  });
});
