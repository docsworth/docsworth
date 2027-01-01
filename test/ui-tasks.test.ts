import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService, TASKS_A_PAGE, TASKS_WORK } from "../src/core/service.js";
import { MAX_TASK_TEXT, openTasks } from "../src/core/tasks.js";
import { gitAt } from "./git-fixture.js";
import { copyAcme, fixedIdentity, NOW, page } from "./helpers.js";
import { mirrorPage, serveMirror, writeMirror } from "./mirror-helpers.js";

// ui_tasks: the unticked tasks across the visible pages, for the app's overview. What it may show, and
// how it taints, over generated pages: finding-work.property.test.ts.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const ON_SECURITY: Identity = { ...LOCAL_IDENTITY, teams: new Set(["security"]) };
/** acme, which has no task of its own, with `files`. */
function repo(files: Record<string, string>) {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), text);
  }
  return acme.root;
}
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const service = (root: string, who: Identity = LOCAL_IDENTITY) => {
  const s = new KnowledgeService(root, fixedIdentity(who), () => NOW);
  cleanups.push(() => s.close());
  return s;
};
const at = (id: string) => `knowledge/onboarding/${id}.md`;
const texts = (r: { pages: { tasks: { text: string }[] }[] }) => r.pages.flatMap((p) => p.tasks.map((t) => t.text));

describe("openTasks: what a page's open tasks are", () => {
  const tasks = (md: string, title = "Page") => openTasks(md, title).tasks.map((t) => t.text);

  it("is each unticked box the page view draws, by its own words", () => {
    expect(tasks("- [ ] one\n- [x] done\n- [X] done too\n- plain\n- [ ] **two** [link](x.md) `code`\n\n1. [ ] three\n")).toEqual(["one", "two link code", "three"]);
  });

  it("isn't a box in code, outside a list, or written some other way", () => {
    expect(tasks("```\n- [ ] in code\n```\n\n    - [ ] indented code\n\n[ ] no list\n\n- [] no space\n- `[ ] x`\n- text [ ] later\n")).toEqual([]);
  });

  it("gives an item its first paragraph, and a nested task its own row", () => {
    expect(tasks("- [ ] parent\n\n  More about it.\n\n  - [ ] child\n  - [x] done child\n")).toEqual(["parent", "child"]);
  });

  it("reads one in a quote, a collapsed section and a list in a table's page alike", () => {
    expect(tasks("> - [ ] quoted\n\n<details>\n<summary>more</summary>\n\n- [ ] folded\n\n</details>\n")).toEqual(["quoted", "folded"]);
  });

  it("cuts a long one, never inside a character", () => {
    const [long] = tasks(`- [ ] ${"x".repeat(MAX_TASK_TEXT - 2)}\u{1d504}${"y".repeat(50)}\n`);
    expect(long).toBe(`${"x".repeat(MAX_TASK_TEXT - 2)}…`);
    expect(tasks(`- [ ] ${"x".repeat(MAX_TASK_TEXT)}\n`)).toEqual(["x".repeat(MAX_TASK_TEXT)]);
  });

  it("says the heading each is under, the title line's counted", () => {
    const r = openTasks("# Page\n\n- [ ] top\n\n## A\n\n- [ ] a\n\n### B\n\n- [ ] b\n", "Page");
    expect(r.headings).toEqual(["Page", "A", "B"]);
    expect(r.levels).toEqual([1, 2, 3]);
    expect(r.tasks).toEqual([{ text: "top", heading: -1 }, { text: "a", heading: 1 }, { text: "b", heading: 2 }]);
  });
});

describe("the day a task says it's for", () => {
  const due = (text: string) => openTasks(`- [ ] ${text}\n`, "Page").tasks[0]!.due;

  it("is one written `by YYYY-MM-DD` or `due YYYY-MM-DD`, and in no other way", () => {
    expect(due("Alert on lag, by 2026-11-12 (Priya)")).toBe("2026-11-12");
    expect(due("**Due** 2026-11-12: write it up")).toBe("2026-11-12");
    for (const other of ["by Friday", "by 12 November", "by 11/12/2026", "2026-11-12", "since 2026-11-12", "due: 2026-11-12", "due on 2026-11-12", "standby 2026-11-12", "by 2026-11-12-rc1", "by 2026-02-30", "by 2026-11"]) expect(due(other), other).toBeUndefined();
  });

  it("is the last of several, and one past where its text is cut", () => {
    expect(due("by 2026-12-01, moved from due 2026-11-12")).toBe("2026-12-01");
    expect(due(`${"word ".repeat(MAX_TASK_TEXT / 5)} by 2026-11-12`)).toBe("2026-11-12");
  });
});

describe("ui_tasks", () => {
  it("marks a task late once its day is past, and gives late ones first: on their page, and their pages", async () => {
    // NOW is 2026-11-02. More tasks than a page's row has, the late one last.
    const many = [...Array.from({ length: TASKS_A_PAGE + 1 }, (_, i) => `- [ ] step ${i + 1}`), "- [ ] ends by 2026-11-02", "- [ ] tell legal by 2026-11-01"].join("\n");
    const root = repo({ [at("a")]: page({ id: "a" }, "- [ ] a, by 2026-11-03"), [at("b")]: page({ id: "b" }, `## Next\n\n${many}`), [at("c")]: page({ id: "c" }, "- [ ] c") });
    const r = await service(root).uiTasks();
    expect(r.pages.map((p) => p.id)).toEqual(["b", "a", "c"]);
    expect(r.pages[0]).toMatchObject({ open: TASKS_A_PAGE + 3, headings: ["Next"] });
    expect(r.pages[0]!.tasks).toHaveLength(TASKS_A_PAGE);
    expect(r.pages[0]!.tasks.slice(0, 2)).toEqual([{ text: "tell legal by 2026-11-01", heading: 0, late: true }, { text: "step 1", heading: 0 }]);
    expect(r.pages.slice(1).flatMap((p) => p.tasks)).toEqual([{ text: "a, by 2026-11-03" }, { text: "c" }]);
  });

  it("judges a day by the clock it answers by, not by the one it read the page at", async () => {
    const root = repo({ [at("a")]: page({ id: "a" }, "- [ ] a, by 2026-11-03") });
    let now = NOW;
    const s = new KnowledgeService(root, fixedIdentity(LOCAL_IDENTITY), () => now);
    cleanups.push(() => s.close());
    expect((await s.uiTasks()).pages[0]!.tasks[0]).not.toHaveProperty("late");
    now = new Date("2026-11-04T00:00:00Z");
    expect((await s.uiTasks()).pages[0]!.tasks[0]).toHaveProperty("late", true);
  });

  it("lists each page with its first tasks, how many it has, and the headings the app links them by", async () => {
    const many = Array.from({ length: TASKS_A_PAGE + 2 }, (_, i) => `- [ ] step ${i + 1}`).join("\n");
    const root = repo({ [at("plan")]: page({ id: "plan", title: "Plan" }, `# Plan\n\n- [ ] before any heading\n\n## Next\n\n- [ ] [write it](on-call.md)\n\n# Loud\n\n- [ ] under an h1\n\n## After\n`), [at("many")]: page({ id: "many", title: "Many" }, many) });
    const r = await service(root).uiTasks();
    expect(r).toMatchObject({ total: 2, others: 0, unread: 0 });
    const [first, second] = r.pages;
    expect(first).toMatchObject({ id: "many", title: "Many", open: TASKS_A_PAGE + 2, headings: [] });
    expect(first!.tasks).toHaveLength(TASKS_A_PAGE);
    // An h1 gets no id in the page view, so a task under one links to its page alone.
    expect(second).toMatchObject({ id: "plan", open: 3, headings: ["Plan", "Next"], tasks: [{ text: "before any heading" }, { text: "write it", heading: 1 }, { text: "under an h1" }] });
    expect(second!.tasks[2]).not.toHaveProperty("heading");
  });

  it("leaves out a deprecated page, a mirrored one, and one with nothing open", async () => {
    const task = "- [ ] do it\n";
    const root = repo({
      [at("live")]: page({ id: "live", status: "draft" }, task),
      [at("gone")]: page({ id: "gone", status: "deprecated" }, task),
      [at("done")]: page({ id: "done" }, "- [x] did it"),
    });
    serveMirror(root);
    await writeMirror(root, { ENG: [mirrorPage("ENG", "100", "Mirrored", task)] });
    const s = service(root);
    expect((await s.uiTasks({ all: true })).pages.map((p) => p.id)).toEqual(["live"]);
    // The mirror is served: the page is there to read.
    expect((await s.uiPage({ id: "mirror:confluence:ENG:100" })).content).toContain("do it");
  });

  it("lists the page last changed first, and by path where git can't tell", async () => {
    const root = repo({ [at("a")]: page({ id: "a" }, "- [ ] a"), [at("b")]: page({ id: "b" }, "- [ ] b") });
    expect(texts(await service(root).uiTasks())).toEqual(["a", "b"]);
    const git = gitAt(root);
    git.commit("2026-09-01");
    git.write({ [at("b")]: page({ id: "b" }, "- [ ] b2") });
    git.commit("2026-10-01");
    const r = await service(root).uiTasks();
    expect(texts(r)).toEqual(["b2", "a"]);
    expect(r.pages.map((p) => p.changed)).toEqual(["2026-10-01", "2026-09-01"]);
  });

  it("by itself lists only pages whose reading would add nothing, and counts the rest", async () => {
    const root = repo({
      [at("open")]: page({ id: "open" }, "- [ ] for anyone"),
      [at("theirs")]: page({ id: "theirs", acl: "security", owner_team: "security" }, "- [ ] for security"),
      [at("names")]: page({ id: "names" }, "- [ ] harmless\n\nSee [the policy](../security/rotate-db-credentials.md).\n"),
      [at("says")]: page({ id: "says", description: "Before [rotation](../security/rotate-db-credentials.md)" }, "- [ ] harmless too"),
      [at("titled")]: page({ id: "titled", title: "After [rotation](../security/rotate-db-credentials.md)" }, "- [ ] and this"),
    });
    const s = service(root, ON_SECURITY);
    expect(await s.uiTasks()).toMatchObject({ pages: [{ id: "open" }], total: 1, others: 4 });
    const all = await s.uiTasks({ all: true });
    expect(all.pages.map((p) => p.id).sort()).toEqual(["names", "open", "says", "theirs", "titled"]);
    expect(all).toMatchObject({ total: 5, others: 0 });
    // With none of the team's own pages given (the first by path is "names"), one that only names theirs still taints.
    const one = service(root, ON_SECURITY);
    expect((await one.uiTasks({ all: true, limit: 1 })).pages.map((p) => p.id)).toEqual(["names"]);
    expect(taintOf(one)).toEqual(["security"]);
    // Someone on no team is shown four, none of which would taint: they can see no team's page.
    expect(await service(root).uiTasks()).toMatchObject({ total: 4, others: 0 });
  });

  it("shows `limit` pages, of how many", async () => {
    const root = repo(Object.fromEntries(Array.from({ length: 23 }, (_, i) => [at(`t${i}`), page({ id: `t${i}` }, "- [ ] x")])));
    const s = service(root);
    expect((await s.uiTasks()).pages).toHaveLength(20);
    expect((await s.uiTasks({ limit: 3 })).pages).toHaveLength(3);
    expect(await s.uiTasks({ limit: 1000 })).toMatchObject({ total: 23, unread: 0 });
  });

  it("reads so much a call, says how many pages are left, and goes on from there", async () => {
    // Four pages of a third of the cap: three fit a call (the third passes the cap), then one.
    const text = `- [ ] x\n\n${"word ".repeat(TASKS_WORK / 15 + 100)}\n`;
    const root = repo(Object.fromEntries(["a", "b", "c", "d"].map((id) => [at(id), page({ id }, text)])));
    const s = service(root);
    expect(await s.uiTasks()).toMatchObject({ total: 3, unread: 1 });
    expect(await s.uiTasks()).toMatchObject({ total: 4, unread: 0 });
  }, 60_000);

  it("reads a page over the cap by itself, one a call", async () => {
    const text = `- [ ] x\n\n${"word ".repeat(TASKS_WORK / 5 + 100)}\n`;
    const root = repo({ [at("a")]: page({ id: "a" }, text), [at("b")]: page({ id: "b" }, text) });
    const s = service(root);
    expect(await s.uiTasks()).toMatchObject({ total: 1, unread: 1 });
    expect(await s.uiTasks()).toMatchObject({ total: 2, unread: 0 });
  }, 60_000);

  it("keeps what one audience is shown from another's", async () => {
    const root = repo({ [at("names")]: page({ id: "names" }, "- [ ] read [how](../security/rotate-db-credentials.md) first") });
    const s = service(root, ON_SECURITY);
    const shared = (s as unknown as { loader: ConstructorParameters<typeof KnowledgeService>[3] }).loader;
    expect(texts(await s.uiTasks({ all: true }))).toEqual(["read how first"]);
    const other = new KnowledgeService(root, fixedIdentity(LOCAL_IDENTITY), () => NOW, shared);
    expect(texts(await other.uiTasks({ all: true }))).toEqual(["read [restricted page] first"]);
  });

  it("answers to `read`: refused where the policy refuses it", async () => {
    const root = repo({ ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\npolicy:\n  tools:\n    read:\n      teams: [platform]\n" });
    await expect(service(root).uiTasks()).rejects.toMatchObject({ code: "forbidden" });
  });
});
