import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GIT, type GitRunner } from "../src/core/git.js";
import { loadRepo } from "../src/core/repo.js";
import { SINCE_LIMITS, sinceText, type SinceVerified, sinceVerified } from "../src/core/since-verified.js";
import { A, B, cleanups, doc, kb } from "./changed-fixture.js";
import { DEFAULT_CONFIG, makeRepo, NOW } from "./helpers.js";

// What changed under a page since it was verified, on real git repositories: which of the files its text names, and
// when that can't be told, which is never the same answer as "none".

const LOCAL = DEFAULT_CONFIG;
const DEPLOY = "scripts/deploy.sh";
const ROLL = "scripts/rollback.sh";
const names = (...paths: string[]) => paths.map((p) => `Run \`${p} --now\`.\n`).join("\n");
const ID = /^[0-9a-f]{40}$/;

type Kb = ReturnType<typeof kb>;
const ask = async (k: Kb, { git = GIT, shown, hides, limits }: { git?: GitRunner; limits?: Partial<typeof SINCE_LIMITS>; shown?: (body: string) => string; hides?: (path: string) => boolean } = {}) => {
  const repo = loadRepo(k.root, undefined, { now: NOW });
  const got = await sinceVerified(git, repo, repo.pages.map((page) => ({ page, shown: shown ? shown(page.body) : page.body, ...(hides ? { hides } : {}) })), ...(limits ? [limits] : []));
  return Object.fromEntries(repo.pages.map((p, i) => [p.id, got[i]!.said]));
};
/** One answer, in a line: `2 of 3 since 2026-10-01: a.sh changed ×2 2026-10-10, b.sh …`. */
const brief = (s: SinceVerified | null) =>
  s === null
    ? null
    : `${s.files.length} of ${s.named}${s.folders ? ` (${s.folders} whole)` : ""} since ${s.since}${s.files.map((f) => ` · ${f.path}${f.files ? ` ${f.files} files` : ""} ${f.change}${f.to ? ` to ${f.to}` : ""}${f.edited ? " and edited" : ""} ×${f.commits} ${f.day}`).join("")}` +
      `${s.together ? ` · ${s.together} with the page` : ""}${s.busy.length ? ` · always: ${s.busy.join(" ")}` : ""}${s.elsewhere ? ` · ${s.elsewhere} elsewhere` : ""}${s.why ? ` · ${s.why}` : ""}`;
const a = async (k: Kb, opts: Parameters<typeof ask>[1] = {}) => brief((await ask(k, opts)).a!);

describe("the files a page names that changed since it was verified", () => {
  it("are those changed, moved or removed, each with its commits and the last one's day", async () => {
    const k = kb();
    const body = names(DEPLOY, ROLL, "scripts/old.sh", "scripts/same.sh");
    k.put("2026-10-01", { [A]: doc("a", body), [DEPLOY]: "one\n", [ROLL]: "roll back\nand wait\n", "scripts/old.sh": "old\n", "scripts/same.sh": "same\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n" });
    k.remove("scripts/old.sh", ROLL);
    k.put("2026-10-08", { "ops/back.sh": "roll back\nand wait\n" });
    const last = k.put("2026-10-10", { [DEPLOY]: "three\n" });
    const got = (await ask(k)).a!;
    expect(brief(got)).toBe("3 of 4 since 2026-10-01 · scripts/deploy.sh changed ×2 2026-10-10 · scripts/old.sh removed ×1 2026-10-08 · scripts/rollback.sh moved to ops/back.sh ×1 2026-10-08");
    expect(got.files[0]!.commit).toBe(last);
    expect(got.compared).toEqual({ base: expect.stringMatching(ID), head: last });
  });

  it("are none, said of all it names, where none did", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\n", "scripts/other.sh": "x\n" });
    k.put("2026-10-10", { "scripts/other.sh": "y\n" });
    expect(await a(k)).toBe("0 of 2 since 2026-10-01");
  });

  it("aren't one put back as it was, nor one whose line endings alone changed", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\nback\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n", [ROLL]: "roll\r\nback\r\n" });
    k.put("2026-10-06", { [DEPLOY]: "one\n" });
    expect(await a(k)).toBe("0 of 2 since 2026-10-01");
  });

  it("are read from the text its reader is shown", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n", [ROLL]: "rolled\n" });
    expect(await a(k, { shown: (body) => body.replace(DEPLOY, "[restricted page]") })).toBe("1 of 1 since 2026-10-01 · scripts/rollback.sh changed ×1 2026-10-05");
  });

  it("aren't those that are always changing: they're said apart", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("app/package.json", DEPLOY)), "app/package.json": "0", [DEPLOY]: "one\n" });
    for (let n = 1; n <= 30; n++) k.put(`2026-10-${String(1 + Math.ceil(n / 2)).padStart(2, "0")}`, { [n % 5 ? "src/x.ts" : "app/package.json"]: `${n}` });
    expect(await a(k)).toBe("0 of 1 since 2026-10-01 · always: app/package.json");
    k.remove("app/package.json");
    k.put("2026-10-20", {});
    expect(await a(k)).toMatch(/^1 of 2 since 2026-10-01 · app\/package\.json removed ×\d 2026-10-20$/);
  });

  it("aren't one that came since, either, once it's always changing", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("app/package.json", DEPLOY)), [DEPLOY]: "one\n" });
    for (let n = 1; n <= 30; n++) k.put("2026-10-10", { [n % 5 ? "src/x.ts" : "app/package.json"]: `${n}` });
    expect(await a(k)).toBe("0 of 1 since 2026-10-01 · always: app/package.json");
  });

  it("aren't those changed only along with the page, by whoever had both in front of them", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY)), [B]: doc("b", names(DEPLOY)), [DEPLOY]: "one\n" });
    k.put("2026-10-05", { [A]: doc("a", `${names(DEPLOY)}\nIt asks where to.\n`), [DEPLOY]: "two\n" });
    let got = await ask(k);
    expect([brief(got.a!), brief(got.b!)]).toEqual(["0 of 1 since 2026-10-01 · 1 with the page", "1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05"]);
    k.put("2026-10-09", { [DEPLOY]: "three\n" });
    got = await ask(k);
    expect([brief(got.a!), brief(got.b!)]).toEqual(["1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-09", "1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×2 2026-10-09"]);
  });

  it("are told of though the page changed with them, where they aren't there now, by the day they went", async () => {
    const k = kb();
    const text = "roll back\nand wait\n";
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: text });
    k.put("2026-10-05", { [DEPLOY]: "two\n", [ROLL]: `${text}again\n` });
    k.remove(DEPLOY, ROLL);
    const went = k.put("2026-10-08", { [A]: doc("a", `${names(DEPLOY, ROLL)}\nAsk first.\n`), "ops/back.sh": `${text}again\n` });
    k.put("2026-10-20", { "ops/back.sh": `${text}again\nor not\n` });
    // What it is now isn't what it was, and its name has changed too: gone, for all git's files say.
    expect(await a(k)).toBe("2 of 2 since 2026-10-01 · scripts/deploy.sh removed ×2 2026-10-08 · scripts/rollback.sh removed ×2 2026-10-08");
    expect((await ask(k)).a!.files.map((f) => f.commit)).toEqual([went, went]);
  });

  it("moved, where one with the same text, or of the same name and mostly the same text, is there instead", async () => {
    const k = kb();
    const text = (n: number, end = "") => `${Array.from({ length: 6 }, (_, i) => `step ${n}.${i}\n`).join("")}${end}`;
    k.put("2026-10-01", { [A]: doc("a", names("old/1.sh", "old/2.sh", "old/3.sh", "ops/4.sh")), "old/1.sh": text(1), "old/2.sh": text(2), "old/3.sh": text(3), "in/ops/4.sh": text(4) });
    k.remove("old/1.sh", "old/2.sh", "old/3.sh", "in/ops/4.sh");
    k.put("2026-10-08", { "new/one.sh": text(1), "new/2.sh": text(2), "new/3.sh": text(9), "to/ops/4.sh": text(4) });
    k.put("2026-10-12", { "new/2.sh": text(2, "one more\n") });
    expect(await a(k)).toBe("3 of 4 since 2026-10-01 · old/1.sh moved to new/one.sh ×1 2026-10-08 · old/2.sh moved to new/2.sh and edited ×1 2026-10-08 · old/3.sh removed ×1 2026-10-08");
    // The page's words find the fourth where it is now: it's there, until it changes.
    k.put("2026-10-15", { "to/ops/4.sh": text(4, "more\n") });
    expect(await a(k)).toContain(" · to/ops/4.sh changed ×2 2026-10-15");
  });

  it("moved, and said to be edited where its text isn't what it was", async () => {
    const text = (...more: string[]) => ["one", "two", "three", "four", ...more, ""].join("\n");
    const [from, to] = ["services/pay/x.sh", "services/payments/x.sh"];
    /** What's said where it moved on the 5th, and these are its texts there from that day on; `alongside`: with the page changed on each day after. */
    const said = async (fm: Record<string, unknown> | null, days: string[], alongside = false) => {
      const k = kb();
      const page = (more = "") => ({ [A]: doc("a", `${fm ? "It pays.\n" : names(from)}${more}`, fm ?? {}) });
      k.put("2026-10-01", { ...page(), [from]: text() });
      k.remove(from);
      for (const [n, its] of days.entries()) k.put(`2026-10-${String(5 + n).padStart(2, "0")}`, { ...(alongside && n ? page("\nMore.\n") : {}), [to]: its });
      return a(k);
    };
    const [moved, edited] = ["", " and edited"].map((it) => `1 of 1 since 2026-10-01 · ${from} moved to ${to}${it} ×1 2026-10-05`);
    for (const fm of [null, { sources: [{ repo: "acme/knowledge", path: "services/pay", commit: "a".repeat(40) }] }]) {
      expect(await said(fm, [text(), text("five")])).toBe(edited);
      expect(await said(fm, [text(), text("five")], true)).toBe(edited);
      expect(await said(fm, [text()])).toBe(moved);
      // Put back as it was, or with its line endings alone changed: what it says is what it was.
      expect(await said(fm, [text(), text("five"), text()])).toBe(moved);
      expect(await said(fm, [text(), text().replaceAll("\n", "\r\n")])).toBe(moved);
      // Whenever it was done: in the commit that moved it, too.
      expect(await said(fm, [text("five")])).toBe(edited);
    }
  });

  it("aren't one that moved with its line endings alone changed, where the page's words still find it", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("ops/deploy.sh")), "in/ops/deploy.sh": "one\ntwo\n" });
    k.remove("in/ops/deploy.sh");
    k.put("2026-10-08", { "to/ops/deploy.sh": "one\r\ntwo\r\n" });
    expect(await a(k)).toBe("0 of 1 since 2026-10-01");
    k.put("2026-10-09", { "to/ops/deploy.sh": "one\r\ntwo\r\nthree\r\n" });
    expect(await a(k)).toMatch(/^1 of 1 since 2026-10-01 · to\/ops\/deploy\.sh changed /);
  });

  it("aren't one added since, which the page named first, until something is done to it", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY)) });
    k.put("2026-10-03", { [DEPLOY]: "one\n" });
    expect(await a(k)).toBe("0 of 1 since 2026-10-01");
    k.put("2026-10-10", { [DEPLOY]: "two\n" });
    expect(await a(k)).toBe("1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-10");
  });

  it("are each page's own, by the day it was verified, however many there are", async () => {
    const k = kb();
    const many = Array.from({ length: 45 }, (_, n) => `scripts/${String(n).padStart(2, "0")}.sh`);
    const all = (text: string) => Object.fromEntries(many.map((path) => [path, text]));
    k.put("2026-10-01", { [A]: doc("a", names(...many)), [B]: doc("b", names(...many), { last_verified: "2026-10-06" }), ...all("one\n") });
    k.put("2026-10-05", all("two\n"));
    k.put("2026-10-10", { [many[7]!]: "three\n" });
    const got = await ask(k);
    expect(brief(got.a!)).toMatch(/^45 of 45 since 2026-10-01 · scripts\/07\.sh changed ×2 2026-10-10 · scripts\/00\.sh changed ×1 2026-10-05 · /);
    expect(brief(got.b!)).toBe("1 of 45 since 2026-10-06 · scripts/07.sh changed ×1 2026-10-10");
  });

  it("count a merge as one commit, on the day it was merged", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY)), [DEPLOY]: "one\n" });
    k.git(["branch", "work"]);
    k.git(["symbolic-ref", "HEAD", "refs/heads/work"]);
    k.put("2026-10-02", { [DEPLOY]: "two\n" });
    k.put("2026-10-03", { [DEPLOY]: "three\n" });
    k.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    k.put("2026-10-09", { [DEPLOY]: "three\n" }, "refs/heads/work");
    expect(await a(k)).toBe("1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-09");
  });
});

describe("a place its reader can't see", () => {
  const hides = (path: string) => /^(?:hidden|knowledge\/parts|tools\/hidden)\//.test(path);
  const TEXT = "dump it\nall of it\nand wait\nthen stop\n";
  /** Paths and their texts, null for one taken away. */
  type Files = Record<string, string | null>;
  type Opts = { config?: string; fm?: Record<string, unknown>; before?: Files };
  /** What's said of a page with `body` after each of `steps`, committed a day apart. */
  const after = async (body: string, first: Files, steps: Files[], { config, fm }: Opts = {}) => {
    const k = kb(config);
    k.git(["remote", "set-url", "origin", "https://github.com/acme/knowledge.git"]);
    const put = (date: string, files: Files) => {
      k.remove(...Object.keys(files).filter((p) => files[p] === null));
      k.put(date, { "keep.txt": date, ...Object.fromEntries(Object.entries(files).flatMap(([p, t]) => (t === null ? [] : [[p, t]]))) });
    };
    put("2026-10-01", { [A]: doc("a", body, fm), ...first });
    const said: (string | null)[] = [];
    for (const [n, step] of steps.entries()) {
      put(`2026-10-1${n}`, step);
      said.push(await a(k, { hides }));
    }
    return said;
  };

  const MOVED: [what: string, body: string, first: Files, step: Files, there: Files, opts?: Opts][] = [
    ["its file moved there", names("tools/dump.sh"), { "tools/dump.sh": TEXT }, { "tools/dump.sh": null }, { "hidden/dump.sh": TEXT }],
    ["its file moved there, and its path is the end of the new one", names("tools/dump.sh"), { "tools/dump.sh": TEXT }, { "tools/dump.sh": null }, { "hidden/tools/dump.sh": TEXT }],
    ["its file moved there, and one like it is in sight", names("tools/dump.sh"), { "tools/dump.sh": TEXT }, { "tools/dump.sh": null, "ops/dump.sh": `${TEXT}now\n` }, { "hidden/dump.sh": TEXT }],
    ["a source of its own moved there", "Nothing named.\n", { "tools/dump.sh": TEXT }, { "tools/dump.sh": null }, { "hidden/dump.sh": TEXT }, { fm: { sources: [{ repo: "acme/knowledge", path: "tools/dump.sh", commit: "a".repeat(40) }] } }],
    ["a picture of its own moved there", "![it](a.assets/x.png)\n", { "knowledge/a.assets/x.png": TEXT }, { "knowledge/a.assets/x.png": null }, { "hidden/x.png": TEXT }],
    ["one there is in a folder of its sources", "Nothing named.\n", { "tools/a.sh": "1\n" }, { "tools/a.sh": "2\n" }, { "tools/hidden/x.sh": "x\n" }, { fm: { sources: [{ repo: "acme/knowledge", path: "tools", commit: "a".repeat(40) }] } }],
    ["one there ends as the path does", names("parts/one.sh"), { "src/parts/one.sh": "1\n" }, { "src/parts/one.sh": "2\n" }, {}, { before: { "hidden/parts/one.sh": "x\n" } }],
    ["one there is where the page would look first", names("parts/one.sh"), { "src/parts/one.sh": "1\n" }, { "src/parts/one.sh": "2\n" }, {}, { before: { "knowledge/parts/one.sh": "x\n" } }],
  ];
  it.each(MOVED)("changes nothing that's said, then or later: %s", async (_what, body, first, step, there, opts) => {
    const later: Files[] = [{ "hidden/dump.sh": `${TEXT}more\n` }, { "hidden/dump.sh": "nothing\nlike\nit\nnow\n", "hidden/tools/dump.sh": "nor this\n" }];
    const without = await after(body, first, [step, {}, {}], opts);
    for (const said of without) expect(said).toMatch(/^1 of 1 since 2026-10-01 · /);
    expect(await after(body, { ...first, ...opts?.before }, [{ ...step, ...there }, ...later], opts)).toEqual(without);
  });

  it("doesn't say by a folder of its sources that something is still in it, or was", async () => {
    const [src, six] = [[{ repo: "acme/knowledge", path: "tools", commit: "a".repeat(40) }], Array.from({ length: 6 }, (_, n) => `tools/${n}.sh`)];
    const all = (text: string | null): Files => Object.fromEntries(six.map((path) => [path, text]));
    // Six went, and what's left there is out of sight: as if nothing were.
    const opts = { fm: { sources: src } };
    const gone = await after("Nothing named.\n", all("1\n"), [all(null)], opts);
    expect(gone).toEqual(["1 of 1 (1 whole) since 2026-10-01 · tools 6 files removed ×1 2026-10-10"]);
    expect(await after("Nothing named.\n", { ...all("1\n"), "tools/hidden/x.sh": "x\n" }, [all(null)], opts)).toEqual(gone);
    // Nothing in sight there, then or now, or a file put where only that was: a folder that isn't there, and a file that came.
    expect(await after("Nothing named.\n", {}, [{}], opts)).toEqual([null]);
    expect(await after("Nothing named.\n", { "tools/hidden/x.sh": "x\n" }, [{}], opts)).toEqual([null]);
    const file: Files[] = [{ tools: "a file\n" }, { tools: "changed\n" }];
    const came = [null, "0 of 1 since 2026-10-01", "1 of 1 since 2026-10-01 · tools changed ×1 2026-10-12"];
    expect(await after("Nothing named.\n", {}, [{}, ...file], opts)).toEqual(came);
    expect(await after("Nothing named.\n", { "tools/hidden/x.sh": "x\n" }, [{ tools: null }, ...file], opts)).toEqual(came);
  });

  it("a source there is neither told of nor counted", async () => {
    const opts = { fm: { sources: ["hidden/own.sh", "tools/own.sh"].map((path) => ({ repo: "acme/knowledge", path, commit: "a".repeat(40) })) } };
    expect(await after("Nothing named.\n", { "hidden/own.sh": "1\n", "tools/own.sh": "1\n" }, [{}, { "hidden/own.sh": "2\n" }], opts)).toEqual(["0 of 1 since 2026-10-01", "0 of 1 since 2026-10-01"]);
  });

  it("a file that came from there is one added", async () => {
    const steps: Files[] = [{ "tools/dump.sh": `${TEXT}now\n` }, {}, { "tools/dump.sh": TEXT }];
    const without = await after(names("tools/dump.sh"), {}, steps);
    expect(without).toEqual(["0 of 1 since 2026-10-01", "0 of 1 since 2026-10-01", "1 of 1 since 2026-10-01 · tools/dump.sh changed ×1 2026-10-12"]);
    expect(await after(names("tools/dump.sh"), { "hidden/dump.sh": TEXT }, [{ ...steps[0], "hidden/dump.sh": null }, {}, steps[2]!])).toEqual(without);
  });
});

describe("what the format spec says, where nothing else here asks", () => {
  it("a file is named by a link, or its path in a code span, a command or a code block", async () => {
    const k = kb();
    const four = ["a", "b", "c", "d"].map((n) => `scripts/${n}.sh`);
    k.put("2026-10-01", { [A]: doc("a", "[It](../scripts/a.sh), `scripts/b.sh`, `bash scripts/c.sh --now`.\n\n```sh\nbash scripts/d.sh\n```\n"), ...Object.fromEntries(four.map((path) => [path, "1\n"])) });
    k.put("2026-10-05", Object.fromEntries(four.map((path) => [path, "2\n"])));
    expect(await a(k)).toBe(`4 of 4 since 2026-10-01${four.map((path) => ` · ${path} changed ×1 2026-10-05`).join("")}`);
  });

  it("a plan, or a page dated in its name, names none by its text", async () => {
    const k = kb();
    k.put("2026-10-01", { "knowledge/plan.md": doc("plan", names(DEPLOY)), "knowledge/outage-2026-09-30.md": doc("outage", names(DEPLOY)), [A]: doc("a", names(DEPLOY)), [DEPLOY]: "one\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n" });
    expect(Object.entries(await ask(k)).filter(([, s]) => s).map(([id]) => id)).toEqual(["a"]);
  });

  it("a change of a file's mode alone is none, and neither is one that no commit has", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\n" });
    k.git(["fast-import", "--quiet", "--force"], {}, `commit refs/heads/main\ncommitter T <t@example.com> ${Date.parse("2026-10-05T12:00:00Z") / 1000} +0000\ndata 0\nfrom refs/heads/main^0\nM 100755 inline ${DEPLOY}\ndata 4\none\n\n`);
    k.write({ [ROLL]: "rolled\n" });
    expect(k.git(["diff", "--summary", "HEAD~1", "HEAD"])).toContain("mode change 100644 => 100755");
    expect(await a(k)).toBe("0 of 2 since 2026-10-01");
  });

  it("a file moved where one of its name has half of its lines, and not where it has less", async () => {
    const lines = (from: number, n: number) => Array.from({ length: n }, (_, i) => `line ${from + i}\n`).join("");
    for (const [shared, said] of [[4, "moved to new/x.sh and edited"], [3, "removed"]] as const) {
      const k = kb();
      k.put("2026-10-01", { [A]: doc("a", names("old/x.sh")), "old/x.sh": lines(0, 8) });
      k.remove("old/x.sh");
      k.put("2026-10-05", { "new/x.sh": lines(0, shared) + lines(100, 8 - shared) });
      expect(await a(k), `${shared} of 8`).toBe(`1 of 1 since 2026-10-01 · old/x.sh ${said} ×1 2026-10-05`);
    }
  });

  it("a file changed by five of the last thirty commits isn't always changing", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("app/package.json")), "app/package.json": "0" });
    for (let n = 1; n <= 30; n++) k.put("2026-10-10", { [n % 6 ? "src/x.ts" : "app/package.json"]: `${n}` });
    expect(await a(k)).toBe("1 of 1 since 2026-10-01 · app/package.json changed ×5 2026-10-10");
  });
});

describe("when it was verified", () => {
  it("is the end of the day its date says: what changed that day was there", async () => {
    const k = kb();
    k.put("2026-09-20", { [A]: doc("a", names(DEPLOY)), [DEPLOY]: "one\n" });
    k.put("2026-10-01", { [DEPLOY]: "two\n" });
    expect(await a(k)).toBe("0 of 1 since 2026-10-01");
    k.put("2026-10-02", { [DEPLOY]: "three\n" });
    expect(await a(k)).toBe("1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-02");
  });

  it("isn't a commit written before that day and brought to the branch after a later one", async () => {
    const k = kb();
    k.put("2026-09-20", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\n" });
    k.put("2026-10-05", { [ROLL]: "rolled\n" });
    k.put("2026-09-28", { [DEPLOY]: "two\n" });
    expect(await a(k)).toBe("2 of 2 since 2026-10-01 · scripts/rollback.sh changed ×1 2026-10-05 · scripts/deploy.sh changed ×1 2026-09-28");
  });

  it("is the commit a record has, where one counts, and that day's later changes are since", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\n" });
    const at = k.put("2026-10-20", { [DEPLOY]: "two\n" });
    k.put("2026-10-20", { [ROLL]: "rolled\n" });
    k.record("a", A, at);
    expect(await a(k)).toBe("1 of 2 since 2026-10-20 · scripts/rollback.sh changed ×1 2026-10-20");
  });
});

describe("where it can't be told", () => {
  const two = () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n" });
    return k;
  };

  it("a history that starts after that day says so, with what it knows changed", async () => {
    const k = kb();
    k.put("2026-10-03", { [A]: doc("a", names(DEPLOY)), [B]: doc("b", names(ROLL)), [DEPLOY]: "one\n", [ROLL]: "roll\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n" });
    const got = await ask(k);
    expect([brief(got.a!), brief(got.b!)]).toEqual([
      "1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05 · the history here starts after that day",
      "0 of 1 since 2026-10-01 · the history here starts after that day",
    ]);
  });

  it("a shallow clone that ends after that day says so, and one that reaches it is read", async () => {
    const k = two();
    k.put("2026-10-07", { "x.txt": "x" });
    const at = (depth: number) => {
      const root = mkdtempSync(join(tmpdir(), "docsworth-since-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      k.git(["clone", "-q", `--depth=${depth}`, `file://${k.root}`, root]);
      return a({ ...k, root });
    };
    expect(await at(1)).toBe("0 of 2 since 2026-10-01 · that day is further back than one look reads");
    expect(await at(3)).toBe("1 of 2 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05");
  });

  it("a shallow clone given the rest of its history is looked at again", async () => {
    const k = two();
    const root = mkdtempSync(join(tmpdir(), "docsworth-since-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    k.git(["clone", "-q", "--depth=1", `file://${k.root}`, root]);
    const clone = { ...k, root };
    expect(await a(clone)).toBe("0 of 2 since 2026-10-01 · that day is further back than one look reads");
    k.git(["-C", root, "fetch", "-q", "--unshallow"]);
    expect(await a(clone)).toBe("1 of 2 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05");
  });

  it("a later commit under more than fifty earlier ones says so: which came first can't be told by their dates", async () => {
    const k = kb();
    k.put("2026-09-20", { [A]: doc("a", names(DEPLOY)), [DEPLOY]: "one\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n" });
    for (let n = 0; n < 50; n++) k.put("2026-09-28", { "x.txt": `${n}` });
    expect(await a(k)).toBe("1 of 1 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05");
    // However far down it is.
    for (const more of ["one more", "and another"]) {
      k.put("2026-09-28", { "x.txt": more });
      expect(await a(k)).toBe("0 of 1 since 2026-10-01 · commits here aren't in the order of their dates");
    }
    // A record says at which commit, whatever the dates.
    k.record("a", A, k.git(["rev-parse", "HEAD"]).trim());
    expect(await a(k)).toBe("0 of 1 since 2026-10-20");
  }, 60_000);

  it("so do more commits, or more days, than one look reads", async () => {
    const k = two();
    expect(await a(k, { limits: { commits: 1, days: 10 } })).toBe("0 of 2 since 2026-10-01 · that day is further back than one look reads");
    k.put("2026-10-06", { [B]: doc("b", names(ROLL), { last_verified: "2026-10-05" }) });
    const got = await ask(k, { limits: { commits: 100, days: 1 } });
    // The last verified are looked at.
    expect([brief(got.a!), brief(got.b!)]).toEqual(["0 of 0 since 2026-10-01 · too many pages were verified on days of their own to look at in one go", "0 of 1 since 2026-10-05"]);
  });

  it("a page verified at a commit this clone doesn't have is newer than it, not unchanged", async () => {
    const k = two();
    k.record("a", A, "f".repeat(40));
    expect(await a(k)).toBe("0 of 0 since 2026-10-20 · it was verified at a commit this clone doesn't have on its branch");
  });

  it("a git that can't read says so, and is asked again: no answer that could pass for none", async () => {
    for (const verb of ["rev-parse", "log", "diff-tree"]) {
      const git: GitRunner = { ...GIT, run: (cwd, args, opts) => (args[0] === verb && args.includes(verb === "rev-parse" ? "--is-shallow-repository" : "-z") && !args.includes("--show-toplevel") ? Promise.resolve({ status: 128, stdout: Buffer.alloc(0), stderr: "fatal: no" }) : GIT.run(cwd, args, opts)) };
      const fresh = two(); // nothing is kept of it
      expect(await a(fresh, { git }), verb).toBe("0 of 0 since 2026-10-01 · git couldn't read the files as they were then");
      expect(await a(fresh), verb).toBe("1 of 2 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05");
    }
  });

  it("a changed file whose name isn't text can't be told of, which says so", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("ops/x.sh")), "z.txt": "z" });
    for (const [day, text] of [["2026-10-01", "one"], ["2026-10-05", "two"]])
      k.git(["fast-import", "--quiet", "--force"], {}, `commit refs/heads/main\ncommitter T <t@example.com> ${Date.parse(`${day}T13:00:00Z`) / 1000} +0000\ndata 0\nfrom refs/heads/main^0\nM 100644 inline "\\377/ops/x.sh"\ndata 3\n${text}\n`);
    expect(await a(k)).toBe("0 of 1 since 2026-10-01 · git couldn't read the files as they were then");
  });
});

describe("a page there's nothing to say of", () => {
  it("was never verified, is about one time, or names no file here", async () => {
    const k = kb();
    k.put("2026-10-01", {
      "knowledge/draft.md": doc("draft", names(DEPLOY), { status: "draft" }),
      "knowledge/retired.md": doc("retired", names(DEPLOY), { status: "deprecated" }),
      "knowledge/decisions/one.md": doc("one", names(DEPLOY)),
      "knowledge/adr.md": doc("adr", names(DEPLOY), { type: "adr" }),
      "knowledge/words.md": doc("words", "No path here.\n"),
      "knowledge/theirs.md": doc("theirs", names("their/service.go")),
      [A]: doc("a", names(DEPLOY)),
      [DEPLOY]: "one\n",
    });
    k.put("2026-10-05", { [DEPLOY]: "two\n" });
    const got = await ask(k);
    expect(Object.entries(got).filter(([, s]) => s).map(([id]) => id)).toEqual(["a"]);
  });

  it("is in a folder outside git, which has no files to name", async () => {
    const repo = makeRepo({ "knowledge/a.md": doc("a", names(DEPLOY)), [DEPLOY]: "one\n" });
    cleanups.push(repo.cleanup);
    expect(await sinceVerified(GIT, repo, repo.pages.map((page) => ({ page, shown: page.body })))).toEqual(repo.pages.map(() => ({ said: null, seen: [] })));
  });
});

describe("a file in `sources`", () => {
  const source = (path: string, repo = "acme/knowledge") => ({ repo, path, commit: "a".repeat(40) });
  const BOTH: [where: string, config: string | undefined][] = [["on GitHub", undefined], ["in local mode", LOCAL]];

  it.each(BOTH)("is one of the files the page names, compared since it was verified as the rest are, %s", async (_where, config) => {
    const k = kb(config);
    const sources = [DEPLOY, "scripts/same.sh", "scripts/none.sh"].map((path) => source(path, "Acme/Knowledge"));
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY, ROLL), { sources }), [B]: doc("b", "Nothing named.\n", { sources }), [DEPLOY]: "one\n", [ROLL]: "roll\n", "scripts/same.sh": "same\n" });
    k.put("2026-10-05", { [DEPLOY]: "two\n", [ROLL]: "rolled\n" });
    const got = await ask(k);
    expect([brief(got.a!), brief(got.b!)]).toEqual([
      "2 of 3 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05 · scripts/rollback.sh changed ×1 2026-10-05",
      "1 of 2 since 2026-10-01 · scripts/deploy.sh changed ×1 2026-10-05",
    ]);
  });

  it("is told of though it's always changing, and on a page about one time, whose text names none", async () => {
    const k = kb();
    const sources = [source("app/package.json")];
    k.put("2026-10-01", { [A]: doc("a", names("app/package.json"), { sources }), "knowledge/decisions/one.md": doc("one", names(DEPLOY), { sources }), "app/package.json": "0", [DEPLOY]: "one\n" });
    k.put("2026-10-02", { [DEPLOY]: "two\n" });
    for (let n = 1; n <= 30; n++) k.put("2026-10-10", { [n % 5 ? "src/x.ts" : "app/package.json"]: `${n}` });
    const got = await ask(k);
    expect([brief(got.a!), brief(got.one!)]).toEqual(Array(2).fill("1 of 1 since 2026-10-01 · app/package.json changed ×6 2026-10-10"));
  });

  it.each(BOTH)("or a folder: each file in it that something was done to, up to five, %s", async (_where, config) => {
    const k = kb(config);
    k.put("2026-10-01", {
      [A]: doc("a", names("services/pay/run.sh"), { sources: [source("services/pay"), source("services/quiet")] }),
      ...Object.fromEntries(["run", "same", "gone", "old"].map((n) => [`services/pay/${n}.sh`, `${n}, at first\n`])),
      "services/payout.sh": "p\n",
      "services/quiet/q.sh": "q\n",
    });
    k.remove("services/pay/gone.sh", "services/pay/old.sh");
    k.put("2026-10-05", { "services/pay/run.sh": "two\n", "services/pay/same.sh": "same, at first\r\n", "services/pay/in/new.sh": "old, at first\n", "services/payout.sh": "p2\n" });
    k.put("2026-10-06", { "services/pay/came.sh": "came\n" });
    expect(await a(k)).toBe(
      "4 of 5 (1 whole) since 2026-10-01 · services/pay/came.sh added ×1 2026-10-06 · services/pay/gone.sh removed ×1 2026-10-05" +
        " · services/pay/old.sh moved to services/pay/in/new.sh ×1 2026-10-05 · services/pay/run.sh changed ×1 2026-10-05",
    );
  });

  it("or a folder with more changed, told of once with how many, and what the page names in it by itself", async () => {
    const k = kb();
    const six = (text: string) => Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`services/pay/${n}.sh`, `${text} ${n}\n`]));
    k.put("2026-10-01", { [A]: doc("a", names("services/pay/1.sh"), { sources: [source("services/pay")] }), [B]: doc("b", "Nothing named.\n", { sources: [source("services/pay")] }), ...six("one") });
    k.put("2026-10-05", six("two"));
    k.put("2026-10-07", { "services/pay/2.sh": "three\n" });
    let got = await ask(k);
    expect([brief(got.a!), brief(got.b!)]).toEqual([
      "2 of 2 (1 whole) since 2026-10-01 · services/pay 6 files changed ×2 2026-10-07 · services/pay/1.sh changed ×1 2026-10-05",
      "1 of 1 (1 whole) since 2026-10-01 · services/pay 6 files changed ×2 2026-10-07",
    ]);
    k.remove("services/pay");
    k.put("2026-10-09", { "services/pay": "a file now\n" });
    got = await ask(k);
    expect(brief(got.b!)).toBe("1 of 1 (1 whole) since 2026-10-01 · services/pay 6 files removed ×3 2026-10-09");
  });

  it("or a folder of any size, where a change of line endings alone is none", async () => {
    const k = kb();
    const large = "a line of it\n".repeat(100_000); // over a megabyte
    const files = (text: string) => Object.fromEntries([...Array.from({ length: 150 }, (_, n) => [`services/pay/${n}.sh`, `${n}\n`]), ["services/pay/large.sql", large], ["services/pay/it.lock", "1\n"], ["services/pay/run.sh", "run\n"]].map(([path, t]) => [path!, t!.replaceAll("\n", text)]));
    k.put("2026-10-01", { [A]: doc("a", names("tools/large.sql"), { sources: [source("services/pay")] }), ".gitattributes": "*.lock -diff\n", "tools/large.sql": large, "services/pay/bytes": "\u0000\n", ...files("\n") });
    k.put("2026-10-05", { "tools/large.sql": large.replaceAll("\n", "\r\n"), ...files("\r\n") });
    const as = (mode: string, date: string, path: string, text: string) =>
      k.git(["fast-import", "--quiet", "--force"], {}, `commit refs/heads/main\ncommitter T <t@example.com> ${Date.parse(`${date}T12:00:00Z`) / 1000} +0000\ndata 0\nfrom refs/heads/main^0\nM ${mode} inline ${path}\ndata ${text.length}\n${text}\n`);
    as("100755", "2026-10-06", "services/pay/run.sh", "run\r\n"); // its mode too
    expect(await a(k)).toBe("0 of 2 (1 whole) since 2026-10-01");
    // Bytes that aren't text changed, whatever they are; and so did a file that's a link now.
    k.put("2026-10-07", { "services/pay/bytes": "\u0000\r\n", "services/pay/7.sh": "seven\r\n" });
    as("120000", "2026-10-08", "services/pay/8.sh", "7.sh");
    expect(await a(k)).toBe("3 of 4 since 2026-10-01 · services/pay/8.sh changed ×2 2026-10-08 · services/pay/7.sh changed ×2 2026-10-07 · services/pay/bytes changed ×1 2026-10-07");
  });

  it("or a line's end that's a CR by itself, which older Macs wrote: no change either, up to as many as one look reads", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("tools/one.sh"), { sources: [source("services/pay")] }), [B]: doc("b", names("tools/one.sh")), "tools/one.sh": "a\rb\r", "services/pay/a.sh": "a\rb\r", "services/pay/b.sh": "c\rd\r", "services/pay/hidden/c.sh": "e\rf\r" });
    k.put("2026-10-05", { "tools/one.sh": "a\nb\n", "services/pay/a.sh": "a\nb\n", "services/pay/b.sh": "c\r\nd\r\n", "services/pay/hidden/c.sh": "e\nf\n" });
    expect(await a(k)).toBe("0 of 2 (1 whole) since 2026-10-01");
    // Past that git alone is asked, and it takes those for changes. What's out of sight is none of the count.
    const hides = (path: string) => path.includes("/hidden/");
    expect(await a(k, { hides, limits: { read: 3 } })).toBe("0 of 2 (1 whole) since 2026-10-01");
    const got = await ask(k, { hides, limits: { read: 2 } });
    expect(brief(got.a!)).toMatch(/^3 of 3 since /);
    // It's each page's own count, whatever else is asked of with it.
    expect(brief(got.b!)).toBe("0 of 1 since 2026-10-01");
  });

  it("or a folder with a file that's always changing, which the page's text names too: it's told of, once", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("app/package.json"), { sources: [source("app")] }), "app/package.json": "0", "app/x.ts": "0" });
    for (let n = 1; n <= 30; n++) k.put("2026-10-10", { [n % 5 ? "src/x.ts" : "app/package.json"]: `${n}` });
    expect(await a(k)).toBe("1 of 1 since 2026-10-01 · app/package.json changed ×6 2026-10-10");
  });

  it("or a folder told of whole, by every commit that touched what changed in it, where that was and where it is, but the page's own", async () => {
    const k = kb();
    const six = (dir: string, text: string) => Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`services/pay/${dir}${n}.sh`, `${n}\nand more\nof it\n${text}`]));
    const pages = (more = "") => ({ [A]: doc("a", `It pays.${more}\n`, { sources: [source("services/pay")] }) });
    k.put("2026-10-01", { ...pages(), ...six("", "") });
    k.put("2026-10-03", { ...pages(" Twice."), ...six("", "with the page\n") });
    k.remove(...Object.keys(six("", "")));
    k.put("2026-10-05", six("lib/", "with the page\n"));
    k.put("2026-10-07", six("lib/", "once\n"));
    k.put("2026-10-08", six("lib/", "twice\n"));
    expect(await a(k)).toBe("1 of 1 (1 whole) since 2026-10-01 · services/pay 6 files changed ×3 2026-10-08");
  });

  it("or a folder that isn't there now, by the day it went, whatever was done to its files before that or where they are since", async () => {
    const six = (dir: string, text: string) => Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`${dir}/${n}.sh`, `${n}\nand more\nof it\n${text}`]));
    const pages = (more = "") => ({ [A]: doc("a", `It pays.${more}\n`, { sources: [source("services/pay")] }) });
    let k = kb();
    k.put("2026-10-01", { ...pages(), ...six("services/pay", "") });
    k.remove("services/pay");
    const renamed = k.put("2026-10-05", six("services/payments", ""));
    k.put("2026-10-20", { "services/payments/1.sh": "1\nand more\nof it\nand edited\n" });
    expect(await a(k)).toBe("1 of 1 (1 whole) since 2026-10-01 · services/pay 6 files removed ×1 2026-10-05");
    expect((await ask(k)).a!.files[0]!.commit).toBe(renamed);

    // Edited by itself, and then taken along with the page: it was there still on the day of the edit.
    k = kb();
    k.put("2026-10-01", { ...pages(), ...six("services/pay", "") });
    k.put("2026-10-03", six("services/pay", "edited\n"));
    k.remove("services/pay");
    const took = k.put("2026-10-05", pages(" No more."));
    expect(await a(k)).toBe("1 of 1 (1 whole) since 2026-10-01 · services/pay 6 files removed ×2 2026-10-05");
    expect((await ask(k)).a!.files[0]!.commit).toBe(took);

    // Along with the page, and nothing else done to it: the page still names a folder that isn't there.
    k = kb();
    k.put("2026-10-01", { ...pages(), "services/pay/1.sh": "one\n" });
    k.remove("services/pay");
    k.put("2026-10-05", pages(" No more."));
    expect(await a(k)).toBe("1 of 1 (1 whole) since 2026-10-01 · services/pay 1 files removed ×1 2026-10-05");
    expect(sinceText((await ask(k)).a!)).toBe("the folder it names changed since: services/pay (1 file, removed 2026-10-05)");
  });

  it("or a folder told of whole, all of it by the page's own commits, where the text names the six that went", async () => {
    const k = kb();
    const six = [1, 2, 3, 4, 5, 6].map((n) => `services/pay/${n}.sh`);
    const pages = (more = "") => ({ [A]: doc("a", `${names(...six)}${more}\n`, { sources: [source("services/pay")] }) });
    k.put("2026-10-01", { ...pages(), ...Object.fromEntries(six.map((path, n) => [path, `${n}\n`])), "services/pay/7.sh": "7\n" });
    k.remove(...six);
    k.put("2026-10-05", { ...pages("Ask first."), "services/pay/7.sh": "seven\n" });
    expect(await a(k)).toBe(`7 of 7 (1 whole) since 2026-10-01 · services/pay 6 files changed ×1 2026-10-05${six.map((path) => ` · ${path} removed ×1 2026-10-05`).join("")}`);
  });

  it("or a folder that changed only along with the page, or not at all", async () => {
    const k = kb();
    const pages = (more = "") => ({ [A]: doc("a", `It pays.${more}\n`, { sources: [source("services/pay")] }) });
    k.put("2026-10-01", { ...pages(), "services/pay/a.sh": "a\n", "services/pay/b.sh": "b\n" });
    expect(await a(k)).toBe("0 of 1 (1 whole) since 2026-10-01");
    k.remove("services/pay/b.sh");
    k.put("2026-10-05", { ...pages(" Twice."), "services/pay/a.sh": "b\n", "services/pay/c.sh": "c\n" });
    expect(await a(k)).toBe("0 of 1 (1 whole) since 2026-10-01 · 1 with the page");
  });

  it("or a folder whose new file the page's text names too: it came, and that's told", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names("services/pay/new.sh"), { sources: [source("services/pay")] }), "services/pay/a.sh": "a\n" });
    k.put("2026-10-05", { "services/pay/new.sh": "new\n" });
    expect(await a(k)).toBe("1 of 1 since 2026-10-01 · services/pay/new.sh added ×1 2026-10-05");
  });

  it.each([
    ["deleted", null, "removed"],
    ["moved", "services/pay/in/a.sh", "moved to services/pay/in/a.sh and edited"],
  ])("or a folder with one changed apart, then %s along with the page: it's told of, by the commit that took it", async (_how, to, what) => {
    const k = kb();
    const pages = (more = "") => ({ [A]: doc("a", `It pays.${more}\n`, { sources: [source("services/pay")] }) });
    const text = "one\ntwo\nthree\n";
    k.put("2026-10-01", { ...pages(), "services/pay/a.sh": text, "services/pay/b.sh": "b\n" });
    k.put("2026-10-05", { "services/pay/a.sh": `${text}four\n` });
    k.remove("services/pay/a.sh");
    k.put("2026-10-07", { ...pages(" Twice."), ...(to ? { [to]: `${text}four\n` } : {}) });
    expect(await a(k)).toBe(`1 of 1 since 2026-10-01 · services/pay/a.sh ${what} ×2 2026-10-07`);
  });

  it("or a folder with one changed apart and one along with the page: both are counted", async () => {
    const k = kb();
    const pages = (more = "") => ({ [A]: doc("a", `It pays.${more}\n`, { sources: [source("services/pay")] }) });
    k.put("2026-10-01", { ...pages(), "services/pay/a.sh": "a\n", "services/pay/b.sh": "b\n", "services/pay/c.sh": "c\n" });
    k.put("2026-10-05", { ...pages(" Twice."), "services/pay/b.sh": "b2\n" });
    k.put("2026-10-06", { "services/pay/a.sh": "a2\n" });
    expect(await a(k)).toBe("1 of 2 since 2026-10-01 · services/pay/a.sh changed ×1 2026-10-06 · 1 with the page");
  });

  describe("a move in or between folders is one change", () => {
    const text = (n: number) => `step ${n}\nand ${n} more\n`;
    /** What's said once `count` files went from one folder to another, as `to` names them, of a page with `sources` and `body`. */
    const moved = async (count: number, to: (n: number) => string, sources: string[], { body = "Nothing named.\n", from = (n: number) => `services/pay/${n}.sh`, of = text } = {}) => {
      const k = kb();
      const all = Array.from({ length: count }, (_, i) => i + 1);
      k.put("2026-10-01", { [A]: doc("a", body, { sources: sources.map((path) => source(path)) }), "services/pay/stays.sh": "s\n", "services/new/there.sh": "t\n", ...Object.fromEntries(all.map((n) => [from(n), of(n)])) });
      k.remove(...all.map(from));
      k.put("2026-10-05", Object.fromEntries(all.map((n) => [to(n), of(n)])));
      return a(k);
    };
    const row = (from: string, to: string, edited = "") => ` · ${from} moved to ${to}${edited} ×1 2026-10-05`;

    it("inside one, whose files are still few enough to list", async () => {
      expect(await moved(3, (n) => `services/pay/in/${n}.sh`, ["services/pay"])).toBe(`3 of 3 since 2026-10-01${[1, 2, 3].map((n) => row(`services/pay/${n}.sh`, `services/pay/in/${n}.sh`)).join("")}`);
    });

    it("of files with one text, each to a place of its own", async () => {
      expect(await moved(2, (n) => `services/pay/in-${n}.sh`, ["services/pay"], { of: () => "the same\n" })).toBe(`2 of 2 since 2026-10-01${[1, 2].map((n) => row(`services/pay/${n}.sh`, `services/pay/in-${n}.sh`)).join("")}`);
    });

    it("from one to another, or from a place the text names", async () => {
      expect(await moved(1, (n) => `services/new/${n}.sh`, ["services/pay", "services/new"])).toBe(`1 of 1 since 2026-10-01${row("services/pay/1.sh", "services/new/1.sh")}`);
      expect(await moved(1, (n) => `services/new/${n}.sh`, ["services/new"], { body: names("tools/1.sh"), from: (n) => `tools/${n}.sh` })).toBe(`1 of 1 since 2026-10-01${row("tools/1.sh", "services/new/1.sh")}`);
    });

    it("through folders that are few enough to list only once what came to them is told of where it was", async () => {
      const k = kb();
      const [pay, inn, out] = [1, 2, 3].map((n) => n).reduce(([p, i, o], n) => [{ ...p, [`services/pay/${n}.sh`]: text(n) }, { ...i, [`services/new/${n}.sh`]: text(n + 3) }, { ...o, [`services/pay/in-${n}.sh`]: text(n + 3), [`services/third/${n}.sh`]: text(n) }], [{}, {}, {}] as Record<string, string>[]);
      k.put("2026-10-01", { [A]: doc("a", "Nothing named.\n", { sources: ["services/pay", "services/new", "services/third"].map((path) => source(path)) }), "services/pay/stays.sh": "s\n", "services/new/there.sh": "t\n", ...pay, ...inn });
      k.remove(...Object.keys({ ...pay, ...inn }));
      k.put("2026-10-05", out!);
      expect(await a(k)).toBe(`6 of 6 since 2026-10-01${[1, 2, 3].map((n) => row(`services/new/${n}.sh`, `services/pay/in-${n}.sh`)).join("")}${[1, 2, 3].map((n) => row(`services/pay/${n}.sh`, `services/third/${n}.sh`)).join("")}`);
    });

    it("made along with the page too, once something was done to the file since", async () => {
      const k = kb();
      const pages = (more = "") => ({ [A]: doc("a", `It pays.${more}\n`, { sources: [source("services/pay")] }) });
      k.put("2026-10-01", { ...pages(), "services/pay/x.sh": text(1), "services/pay/y.sh": text(2) });
      k.remove("services/pay/x.sh");
      k.put("2026-10-05", { ...pages(" Twice."), "services/pay/in/x.sh": text(1), "services/pay/z.sh": "z\n" });
      expect(await a(k)).toBe("0 of 1 (1 whole) since 2026-10-01 · 1 with the page");
      // It's one file, which something was done to apart from the page: told of where it was. The other came along with the page, and that alone.
      k.put("2026-10-06", { "services/pay/in/x.sh": `${text(1)}once more\n`, "services/pay/new.sh": "new\n" });
      expect(await a(k)).toBe("2 of 3 since 2026-10-01 · services/pay/new.sh added ×1 2026-10-06 · services/pay/x.sh moved to services/pay/in/x.sh and edited ×1 2026-10-05 · 1 with the page");
      k.put("2026-10-08", { "services/pay/new.sh": "newer\n" });
      expect(await a(k)).toContain(" · services/pay/new.sh changed ×2 2026-10-08 · ");
    });

    it("told by its very text before one that's only like it, and by likeness only where nothing else is as like", async () => {
      const like = (own: string) => `import a\nimport b\nimport c\nexport d\n${own}\n`;
      const history = async (first: Record<string, string>, then: Record<string, string>) => {
        const k = kb();
        k.put("2026-10-01", { [A]: doc("a", "Nothing named.\n", { sources: [source("services")] }), "services/stays.sh": "s\n", ...first });
        k.remove(...Object.keys(first));
        k.put("2026-10-05", then);
        return a(k);
      };
      // One went, and the other moved to where both are like what came.
      expect(await history({ "services/a/index.ts": like("a"), "services/b/index.ts": like("b") }, { "services/c/index.ts": like("b") })).toBe(
        "2 of 2 since 2026-10-01 · services/a/index.ts removed ×1 2026-10-05 · services/b/index.ts moved to services/c/index.ts ×1 2026-10-05",
      );
      // The same, where the one that moved isn't a file the page has anything to do with.
      expect(await history({ "services/a/index.ts": like("a"), "other/index.ts": like("b") }, { "services/c/index.ts": like("b") })).toBe(
        "2 of 2 since 2026-10-01 · services/a/index.ts removed ×1 2026-10-05 · services/c/index.ts added ×1 2026-10-05",
      );
      // Which of the two came can't be told, or where the one that went is.
      expect(await history({ "services/a/index.ts": like("a"), "services/b/index.ts": like("b") }, { "services/c/index.ts": like("c") })).toBe(
        "3 of 3 since 2026-10-01 · services/a/index.ts removed ×1 2026-10-05 · services/b/index.ts removed ×1 2026-10-05 · services/c/index.ts added ×1 2026-10-05",
      );
      expect(await history({ "services/a/index.ts": like("a") }, { "services/c/index.ts": like("c"), "other/index.ts": like("d") })).toBe(
        "2 of 2 since 2026-10-01 · services/a/index.ts removed ×1 2026-10-05 · services/c/index.ts added ×1 2026-10-05",
      );
      // Once the one whose text is there is found, nothing else is as like the other.
      expect(await history({ "services/a/index.ts": like("a"), "services/b/index.ts": like("b") }, { "services/c/index.ts": like("b"), "services/d/index.ts": like("d") })).toBe(
        "2 of 2 since 2026-10-01 · services/a/index.ts moved to services/d/index.ts and edited ×1 2026-10-05 · services/b/index.ts moved to services/c/index.ts ×1 2026-10-05",
      );
      // Of one text, the one with its name.
      expect(await history({ "services/a/1.ts": like("a"), "services/b/2.ts": like("a") }, { "services/c/2.ts": like("a") })).toBe(
        "2 of 2 since 2026-10-01 · services/a/1.ts removed ×1 2026-10-05 · services/b/2.ts moved to services/c/2.ts ×1 2026-10-05",
      );
    });

    it("of several with one text and one name, each to the place whose path ends most like its own, before any of another name", async () => {
      const k = kb();
      const were = ["old/a/__init__.py", "old/b/__init__.py", "old/c/first.py"];
      const are = ["services/a/other.py", "services/b/__init__.py", "services/x/a/__init__.py"];
      k.put("2026-10-01", { [A]: doc("a", names(...were)), ...Object.fromEntries(were.map((path) => [path, "#\n"])) });
      k.remove(...were);
      k.put("2026-10-05", Object.fromEntries(are.map((path) => [path, "#\n"])));
      expect(await a(k)).toBe(`3 of 3 since 2026-10-01${row(were[0]!, are[2]!)}${row(were[1]!, are[1]!)}${row(were[2]!, are[0]!)}`);
    });

    it("of a file in its sources to one that's always changing: told of where it was, and not as one that isn't counted", async () => {
      const k = kb();
      k.put("2026-10-01", { [A]: doc("a", names("app/x.sh"), { sources: [source("services/x.sh")] }), "services/x.sh": text(1), "services/stays.sh": "s\n" });
      k.remove("services/x.sh");
      k.put("2026-10-05", { "app/x.sh": `${text(1)}and more\n` });
      for (let n = 1; n <= 30; n++) k.put("2026-10-10", { [n % 5 ? "src/x.ts" : "app/x.sh"]: `${text(1)}${n}\n` });
      expect(await a(k)).toBe(`1 of 1 since 2026-10-01${row("services/x.sh", "app/x.sh", " and edited")}`);
    });

    it("isn't asked by likeness of more than twenty files with one name", async () => {
      const history = async (went: number) => {
        const k = kb();
        const all = Array.from({ length: went }, (_, n) => [`services/${n}/index.ts`, text(n)] as const);
        k.put("2026-10-01", { [A]: doc("a", "Nothing named.\n", { sources: [source("services")] }), "services/stays.sh": "s\n", ...Object.fromEntries(all) });
        k.remove(...all.map(([path]) => path));
        k.put("2026-10-05", { "services/new/index.ts": `${text(3)}and more\n` });
        return a(k);
      };
      expect(await history(20)).toBe("1 of 1 (1 whole) since 2026-10-01 · services 20 files changed ×1 2026-10-05"); // one of them moved
      expect(await history(21)).toBe("1 of 1 (1 whole) since 2026-10-01 · services 22 files changed ×1 2026-10-05");
    });

    it("to where another file was for a while: what was done to that one isn't counted", async () => {
      const k = kb();
      k.put("2026-10-01", { [A]: doc("a", names("ops/x.sh")), "in/ops/x.sh": text(1) });
      k.put("2026-10-03", { "to/ops/x.sh": "another\n" });
      k.remove("to/ops/x.sh");
      k.put("2026-10-04", {});
      k.remove("in/ops/x.sh");
      k.put("2026-10-05", { "to/ops/x.sh": `${text(1)}and more\n` });
      expect(await a(k)).toBe("1 of 1 since 2026-10-01 · to/ops/x.sh changed ×1 2026-10-05"); // where the text's words find it
    });

    it("into a folder of its sources, where the text's words find it in its new place too", async () => {
      const k = kb();
      k.put("2026-10-01", { [A]: doc("a", names("tools/1.sh"), { sources: [source("services")] }), "tools/1.sh": text(1), "services/stays.sh": "s\n" });
      k.remove("tools/1.sh");
      k.put("2026-10-05", { "services/tools/1.sh": text(1) });
      expect(await a(k)).toBe(`1 of 1 since 2026-10-01${row("tools/1.sh", "services/tools/1.sh")}`);
    });

    it("whichever of its two places the page's text names, and whatever was done to it since", async () => {
      for (const place of ["services/pay/x.sh", "services/new/x.sh"]) {
        const k = kb();
        k.put("2026-10-01", { [A]: doc("a", names(place), { sources: [source("services/pay"), source("services/new")] }), "services/pay/x.sh": text(1), "services/pay/stays.sh": "s\n", "services/new/there.sh": "t\n" });
        k.remove("services/pay/x.sh");
        k.put("2026-10-05", { "services/new/x.sh": `${text(1)}and once more\n` });
        k.put("2026-10-07", { "services/new/x.sh": `${text(1)}and twice\n` });
        expect(await a(k), place).toBe(`1 of 1 since 2026-10-01${row("services/pay/x.sh", "services/new/x.sh", " and edited")}`);
      }
    });

    it("of a file that was edited too, though the folder is named twice over: by its own, and by one around it", async () => {
      const k = kb();
      const [was, is] = [[1, 2, 3], [1, 2, 3]].map((all, at) => Object.fromEntries(all.map((n) => [`services/pay/${at ? "in/" : ""}${n}.sh`, `${text(n)}${at ? "edited\n" : ""}`]))) as [Record<string, string>, Record<string, string>];
      k.put("2026-10-01", { [A]: doc("a", "Nothing named.\n", { sources: [source("services"), source("services/pay")] }), ...was });
      k.remove(...Object.keys(was));
      k.put("2026-10-05", is);
      const three = `3 of 3 since 2026-10-01${[1, 2, 3].map((n) => row(`services/pay/${n}.sh`, `services/pay/in/${n}.sh`, " and edited")).join("")}`;
      expect(await a(k, { limits: { read: 3 } })).toBe(three);
      expect(await a(k, { limits: { read: 2 } })).toMatch(/^2 of 2 \(2 whole\) since /); // three gone and three that came
    });

    it("but where the folder it left is told of whole, the one it came to still says what came", async () => {
      expect(await moved(6, (n) => `services/new/${n}.sh`, ["services/pay", "services/new"])).toBe("2 of 2 (2 whole) since 2026-10-01 · services/new 6 files changed ×1 2026-10-05 · services/pay 6 files changed ×1 2026-10-05");
      // Six in one folder and as many out of it: six there, not twelve.
      expect(await moved(6, (n) => `services/pay/in/${n}.sh`, ["services/pay"])).toBe("1 of 1 (1 whole) since 2026-10-01 · services/pay 6 files changed ×1 2026-10-05");
    });
  });

  it("in another repository is counted, since it can't be compared here", async () => {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", names(DEPLOY), { sources: [source("a.sh", "acme/infra"), source(DEPLOY, "acme/infra")] }), [B]: doc("b", "Nothing named.\n", { sources: [source("a.sh", "acme/infra")] }), [DEPLOY]: "one\n" });
    const got = await ask(k);
    expect([brief(got.a!), brief(got.b!)]).toEqual(["0 of 1 since 2026-10-01 · 2 elsewhere", null]);
    // Nor is it said that this couldn't be told of one that names nothing here.
    k.record("b", B, "f".repeat(40));
    expect(brief((await ask(k)).b!)).toBeNull();
    // And where the comparison can't be made, it's said still, whatever the reason.
    k.record("a", A, "f".repeat(40));
    expect(brief((await ask(k)).a!)).toMatch(/^0 of 0 since 2026-10-20 · 2 elsewhere · it was verified at a commit/);
    expect(brief((await ask(k, { limits: { commits: 40, days: 0 } })).a!)).toContain(" · 2 elsewhere · ");
    const git: GitRunner = { ...GIT, run: (cwd, args, opts) => (args[0] === "log" ? Promise.resolve({ status: 128, stdout: Buffer.alloc(0), stderr: "fatal: no" }) : GIT.run(cwd, args, opts)) };
    expect(brief((await ask(k, { git, limits: { commits: 41 } })).a!)).toContain(" · 2 elsewhere · git couldn't");
  });
});

describe("on the command line", () => {
  const cli = (...args: string[]) => {
    const env = { ...process.env, DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: undefined, GH_TOKEN: undefined };
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", ...args], { encoding: "utf8", env });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const old = (id: string, body: string, fm: Record<string, unknown> = {}) => doc(id, body, { last_verified: "2026-06-01", review_every: "30d", ...fm });
  const history = () => {
    const k = kb(LOCAL);
    k.put("2026-06-01", {
      [A]: old("a", names(DEPLOY, "scripts/same.sh")),
      [B]: old("b", names("scripts/same.sh")),
      "knowledge/c.md": old("c", "Run `scripts/gone.sh`, then `scripts/2.sh`, `scripts/3.sh`, `scripts/4.sh` and `scripts/moved.sh`.\n"),
      "knowledge/early.md": old("early", names(DEPLOY), { last_verified: "2026-05-01" }),
      "knowledge/none.md": old("none", "It names no file.\n"),
      "knowledge/edited.md": old("edited", names("scripts/edited.sh")),
      [DEPLOY]: "one\n",
      "scripts/edited.sh": "one\ntwo\n",
      ...Object.fromEntries(["same", "gone", "2", "3", "4", "moved"].map((n) => [`scripts/${n}.sh`, `${n}, at first\n`])),
    });
    k.put("2026-07-01", { [DEPLOY]: "two\n", "scripts/2.sh": "x\n" });
    k.remove("scripts/gone.sh", "scripts/moved.sh", "scripts/edited.sh");
    k.put("2026-07-02", { "scripts/3.sh": "x\n", "scripts/4.sh": "x\n", "ops/moved.sh": "moved, at first\n", "ops/edited.sh": "one\ntwo\n" });
    k.put("2026-07-03", { "ops/edited.sh": "one\ntwo\nthree\n" });
    return k;
  };

  it("`stale` says of an overdue page which files changed, and of which it couldn't tell", () => {
    const k = history();
    const { out, err } = cli("stale", k.root);
    const said = Object.fromEntries(out.split("\n").flatMap((l) => (l.startsWith("overdue") ? [[l.split(/\s+/)[1], l.split("; ")[1] ?? null]] : [])));
    expect(said).toEqual({
      a: "1 of the 2 files it names changed since: scripts/deploy.sh (2026-07-01)",
      b: null,
      c: "all 5 files it names changed since: scripts/3.sh (2026-07-02), scripts/4.sh (2026-07-02), scripts/gone.sh (removed 2026-07-02) and 2 more",
      early: "the file it names changed since: scripts/deploy.sh (2026-07-01)",
      edited: "the file it names changed since: scripts/edited.sh (moved to ops/edited.sh 2026-07-02, and its text changed)",
      none: null,
    });
    expect(err).toContain("docsworth: couldn't tell of 1 page whether every file it names is as it was when last verified: the history here starts after that day\n");
    const json = JSON.parse(cli("stale", k.root, "--json").out) as { id: string; files_since?: SinceVerified }[];
    expect(json.find((e) => e.id === "none")).not.toHaveProperty("files_since"); // it names no file
    expect(Object.fromEntries(json.map((e) => [e.id, brief(e.files_since ?? null)]))).toMatchObject({ a: "1 of 2 since 2026-06-01 · scripts/deploy.sh changed ×1 2026-07-01", b: "0 of 1 since 2026-06-01" });
  });

  it("`stale` says it of what's in `sources` too, on the overdue line, though GitHub isn't asked or can't be", () => {
    const k = kb();
    const sources = [DEPLOY, "services/pay"].map((path) => ({ repo: "acme/knowledge", path, commit: "a".repeat(40) }));
    const six = (text: string) => Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`services/pay/${n}.sh`, text]));
    k.put("2026-06-01", { [A]: old("a", "Nothing named.\n", { sources }), [DEPLOY]: "one\n", ...six("one\n") });
    k.put("2026-07-01", { [DEPLOY]: "two\n", ...six("two\n") });
    const line = /^overdue .*; all 2 files and folders it names changed since: scripts\/deploy\.sh \(2026-07-01\), services\/pay \(6 files, 2026-07-01\)$/m;
    expect(cli("stale", k.root, "--no-sources").out).toMatch(line);
    expect(cli("stale", k.root).out).toMatch(line);
  });

  it("`verify` says it of the pages it verifies, by the day they were last verified, and a file that's gone once", () => {
    const k = history();
    const { code, out } = cli("verify", join(k.root, A), join(k.root, "knowledge/c.md"), join(k.root, B), join(k.root, "knowledge/edited.md"), "--dir", k.root);
    expect(code).toBe(0);
    expect(out).toMatch(/^\nVerified 4 pages/);
    expect(out).toMatch(
      new RegExp(
        "3 pages name files that changed since they were last verified\\. Check what they say of them:\n" +
          "  knowledge/a\\.md, verified 2026-06-01: scripts/deploy\\.sh, changed 2026-07-01 \\([0-9a-f]{7}\\)\n" +
          "  knowledge/c\\.md, verified 2026-06-01: scripts/3\\.sh, changed 2026-07-02 \\([0-9a-f]{7}\\)\n",
      ),
    );
    expect(out).toMatch(/scripts\/moved\.sh, moved to ops\/moved\.sh 2026-07-02 \([0-9a-f]{7}\)\n/);
    expect(out).toMatch(/scripts\/edited\.sh, moved to ops\/edited\.sh 2026-07-02 \([0-9a-f]{7}\), and its text changed\n/);
    expect(out.split("scripts/gone.sh")).toHaveLength(2);
    // Verified today, there's nothing since.
    expect(cli("verify", join(k.root, A), "--dir", k.root).out).toMatch(/^\nVerified 0 pages \(1 already verified today, 0 left\)\.\nNothing/);
  });
});
