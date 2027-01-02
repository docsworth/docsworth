import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Affected, affected, annotateAffected, failing, formatAffected, isDeliberate, markdownAffected, toCheck } from "../src/core/affected.js";
import { codeSpan } from "../src/core/sources.js";
import { gitAt } from "./git-fixture.js";
import { NOW, page } from "./helpers.js";

// What `docsworth affected` may say of pages not everyone can see: nothing but how many. Each case is a random
// repository and change, made twice with the hidden pages called something else: both reports must be the same
// word for word, and hold none of their names. AFFECTED_SEEDS=<n> runs more, from AFFECTED_FROM.

const RUNS = Number(process.env.AFFECTED_SEEDS ?? 24);
const FROM = Number(process.env.AFFECTED_FROM ?? 1);
const PER_TEST = 6;

function rng(seed: number) {
  let x = (seed * 48271) % 2147483647;
  const next = (n: number) => (x = (x * 48271) % 2147483647) % n;
  next(2);
  return { next, chance: (percent: number) => next(100) < percent, pick: <T>(of: readonly T[]): T => of[next(of.length)]! };
}

/** How a page comes to be hidden: as it is now, as it was before the change, or both. */
const HOW = ["restricted", "invalid", "closed", "opened", "opened elsewhere", "taken away", "written again"] as const;
type How = (typeof HOW)[number];

/** What a case had in it that a report could tell: a test that counts none of one kind would prove nothing about it. */
const reached = { cases: new Set<string>(), hidden: new Map<How, number>(), inTitle: 0, inFile: 0, inPath: 0, inBody: 0, siteMoved: 0, rootMoved: 0, byRoute: 0, named: 0, counted: 0, updated: 0, fails: 0, byAlert: 0, alertHidden: 0, inAlert: 0, unread: 0, notes: 0, byFolder: 0, byTheirFolder: 0 };

async function report(seed: number, salt: number): Promise<{ words: string[]; r: Affected; out: string[]; r0: Affected }> {
  const r = rng(seed);
  // The names alone differ between the two: letters no other word here has, and as many of them.
  const w = rng(7919 * seed + salt + 1);
  const words = [0, 1, 2].map((i) => `${"qzx"[i]}${Array.from({ length: 7 }, () => w.pick([..."qzxjvk"])).join("")}`);
  // What the change does to the config: another docs site's address, or a folder of pages that leaves the hidden ones out.
  const [siteMoves, rootMoves] = [r.chance(35), r.chance(25)];
  if (siteMoves) reached.siteMoved++;
  if (rootMoves) reached.rootMoved++;
  const config = (root: string, site: string) => `format: 1\nknowledge_root: ${root}\nsite_url: https://${site}.example.com/\ngithub:\n  org: acme\n  repo: acme/shop\n`;
  // One closed by the change was everyone's before it, and out of the pages' folder it's no page to close.
  const how = () => r.pick(rootMoves ? HOW.filter((h) => h !== "closed") : HOW);
  const hidden = words.map((word) => ({ how: how(), id: `rb-${word}`, path: `docs/sec/${word}-page.md`, slug: `/private/${word}`, title: `The ${word} one` }));
  const scripts = [...Array.from({ length: 4 }, (_, i) => `scripts/s${i}.sh`), `scripts/${hidden[0]!.id}.sh`];
  const text = (i: number, more = "") => `${Array.from({ length: 12 }, (_, k) => `echo ${i} ${k}`).join("\n")}\n${more}`;
  /** A way to name hidden page `h`, in a page's text or its title. */
  const naming = (h: (typeof hidden)[number]) => {
    const route = r.chance(25);
    if (route) reached.byRoute++;
    return route ? `see [it](https://${r.pick(siteMoves ? ["old", "new"] : ["old"])}.example.com${h.slug})` : r.pick([`see ${h.id}`, `see ${h.path}`, `see [it](../${h.path.slice(5)})`, `not \`${h.id}\``, `see [${h.title}](/${h.path})`]);
  };
  const body = (own: number) => {
    const lines = Array.from({ length: 3 }, () => {
      const [file, h] = [r.pick(scripts), r.pick(hidden)];
      return r.pick([`Run \`${file}\`.`, `Run \`${file}\`.`, `Do ${naming(h)}.`, `Run \`${file}\`, ${naming(h)}.`, "Wait."]);
    });
    if (lines.some((l) => words.some((word) => l.replace(/scripts\/\S+/g, "").includes(word)))) reached.inBody++;
    return `${lines.join("\n\n")}\n\n${`Page ${own}.\n`.repeat(20)}`;
  };
  const source = (path: string) => ({ sources: [{ repo: "acme/shop", path, commit: "a".repeat(40) }] });
  // A folder too, and where the pages move, the one they leave: a page can name it now, and what changed in it is hidden pages.
  const named = () => {
    if (!r.chance(40)) return r.pick(scripts);
    if (rootMoves) reached.byTheirFolder++;
    return rootMoves ? "docs/sec" : "scripts";
  };

  const root = mkdtempSync(join(tmpdir(), "docsworth-affected-p-"));
  try {
    const g = gitAt(root);
    const before: Record<string, string> = { ".knowledge/config.yaml": config("docs", "old"), CODEOWNERS: "/docs/ @acme/platform\n" };
    const after: Record<string, string> = siteMoves || rootMoves ? { ".knowledge/config.yaml": config(rootMoves ? "docs/pub" : "docs", siteMoves ? "new" : "old") } : {};
    const gone: string[] = [];
    scripts.forEach((path, i) => (before[path] = text(i)));
    hidden.forEach((h, i) => {
      reached.hidden.set(h.how, (reached.hidden.get(h.how) ?? 0) + 1);
      const b = body(10 + i);
      const as = (fm: Record<string, unknown>, text = b) => page({ id: h.id, title: h.title, slug: h.slug, ...(r.chance(40) ? source(r.pick(scripts)) : {}), ...fm }, text);
      const closed = { acl: "security" };
      before[h.path] = as(h.how === "invalid" ? { type: "nope" } : h.how === "closed" ? {} : closed);
      if (h.how === "closed") after[h.path] = as(closed);
      if (h.how === "opened") after[h.path] = as({});
      if (h.how === "opened elsewhere") after[`docs/pub/opened-${i}.md`] = as({ id: `opened-${i}`, title: `Opened ${i}` });
      if (h.how === "written again") after[`docs/pub/again-${i}.md`] = as({ title: `Again ${i}` }, "`scripts/s0.sh`\n");
      if (["opened elsewhere", "taken away", "written again"].includes(h.how)) gone.push(h.path);
    });
    for (let i = 0; i < 4; i++) {
      const inPath = i === 0 && r.chance(30);
      const titled = r.chance(50) ? `, ${naming(r.pick(hidden))}` : "";
      if (inPath) reached.inPath++;
      if (titled) reached.inTitle++;
      const path = inPath ? `docs/pub/${hidden[1]!.id}/open.md` : `docs/pub/open-${i}.md`;
      const fm = { id: `open-${i}`, title: `Open ${i}${titled}`, status: r.pick(["canonical", "canonical", "draft"]), ...(r.chance(50) ? source(named()) : {}) };
      const b = body(i);
      before[path] = page(fm, b);
      if (r.chance(25)) after[path] = page(fm, `${b}Edited.\n`);
    }
    // Rules files, one called as a hidden page is, whose alerts link to open pages, hidden ones and none, and may have a hidden page's name in theirs.
    const link = () => {
      const [h, open] = [r.pick(hidden), r.next(4)];
      const target = r.pick(["open", "open", "hidden", "hidden", "none"] as const);
      const [id, path, route] = target === "open" ? [`open-${open}`, `docs/pub/open-${open}.md`, `/pub/open-${open}`] : target === "hidden" ? [h.id, h.path, h.slug] : ["nowhere", "docs/nowhere.md", "/nowhere"];
      return { hidden: target === "hidden", url: r.pick([path, path, `https://github.com/acme/shop/blob/main/${path}`, `https://kb.example.net/p/${id}`, `https://${r.pick(["old", "new"])}.example.com${route}`]) };
    };
    const ruleFiles = ["rules/node.yml", "rules/more.yaml", `rules/${hidden[1]!.id}.yml`].map((path) => ({ path, alerts: Array.from({ length: 5 }, (_, i) => ({ name: `Alert${i}${r.chance(30) ? ` ${naming(r.pick(hidden))}` : ""}`, ...link() })) }));
    const rulesText = (alerts: { name: string; url: string }[], at: (i: number) => number, end = "") =>
      `groups:\n- name: g\n  rules:\n${alerts.map((a, i) => `  - alert: ${JSON.stringify(a.name)}\n    expr: up > ${at(i)}\n    annotations: { runbook_url: ${JSON.stringify(a.url)} }\n`).join("")}${end}`;
    const [whole, broken] = ["", "  - alert: [\n"];
    const changedRules = ruleFiles.map(({ path, alerts }) => {
      const what = r.pick(["none", "edit", "edit", "edit", "remove one", "add one", "remove", "move", "was broken", "is broken"] as const);
      const n = r.next(alerts.length);
      const old = what === "add one" ? alerts.toSpliced(n, 1) : alerts;
      before[path] = rulesText(old, (i) => i, what === "was broken" ? broken : whole);
      if (what === "remove one") after[path] = rulesText(alerts.toSpliced(n, 1), (i) => (i < n ? i : i + 1));
      if (what === "add one") after[path] = rulesText(alerts, (i) => (i < n ? i : i === n ? 99 : i - 1));
      if (["edit", "was broken", "is broken"].includes(what)) after[path] = rulesText(alerts, (i) => (i === n ? 99 : i), what === "is broken" ? broken : whole);
      if (what === "remove" || what === "move") gone.push(path);
      if (what === "move") after[path.replace("rules/", "alerts/")] = rulesText(alerts, (i) => (i === n ? 99 : i));
      if (what !== "none" && !what.endsWith("broken") && alerts[n]!.hidden) reached.alertHidden++;
      return what;
    });
    if (changedRules.some((what) => what.endsWith("broken"))) reached.unread++;
    g.write(before);
    g.commit("2026-10-15");
    g.git(["checkout", "-q", "-b", "change"]);
    g.remove(...gone);
    g.write(after);
    scripts.forEach((path, i) => {
      const what = r.pick(["none", "edit", "edit", "remove", "move", "move"] as const);
      if (what !== "none" && i === 4) reached.inFile++;
      if (what === "edit") g.write({ [path]: text(i, "echo more\n") });
      if (what === "remove" || what === "move") g.remove(path);
      if (what === "move") g.write({ [r.chance(50) ? `scripts/moved-${i}.sh` : `scripts/${i}/${hidden[2]!.id}.sh`]: text(i) });
    });
    g.commit("2026-10-20");
    const got = await affected(root, { base: "main", now: NOW });
    // The commits' ids are of everything in them.
    const r0 = { ...got, base: "", head: "" };
    return { words, r: got, r0, out: [JSON.stringify(r0, null, 1), formatAffected(got), markdownAffected(got), annotateAffected(got), failing(got) ?? ""] };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("what's told of pages not everyone can see", () => {
  for (let first = FROM; first < FROM + RUNS; first += PER_TEST) {
    const seeds = Array.from({ length: Math.min(PER_TEST, FROM + RUNS - first) }, (_, i) => first + i);
    it(`is a count alone, and each form of the report names the same pages: seeds ${seeds[0]} to ${seeds.at(-1)}`, async () => {
      for (const seed of seeds) {
        const [a, b] = [await report(seed, 0), await report(seed, 1)];
        expect(a.words, `seed ${seed}`).not.toEqual(b.words);
        expect(a.out, `seed ${seed}`).toEqual(b.out);
        for (const { words, out } of [a, b]) for (const word of words) for (const text of out) expect(text.toLowerCase(), `seed ${seed}`).not.toContain(word);

        const [json, text, markdown, notes] = a.out as [string, string, string, string];
        expect(JSON.parse(json), `seed ${seed}`).toEqual(a.r0);
        const [left, done] = [toCheck(a.r), a.r.pages.filter((p) => p.updated)];
        const lines = text.split("\n");
        const edited = lines.includes("Updated in this change:") ? lines.slice(lines.indexOf("Updated in this change:") + 1).filter((l) => l.startsWith("  ")) : [];
        expect([...lines.flatMap((l) => / \(platform, [^)]*\)$/.exec(l)?.input.replace(/ \(platform, [^)]*\)$/, "") ?? []), ...edited], `seed ${seed}`).toEqual([...left.map((p) => `${p.path}: ${p.title}`), ...done.map((p) => `  ${p.path}: ${p.title}`)]);
        expect(markdown.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.replace(/ \(`platform`, [^)]*\)$/, "")), `seed ${seed}`).toEqual([...left, ...done].map((p) => `- ${codeSpan(p.title)}, ${codeSpan(p.path)}`));
        expect((notes.match(/^::notice file=[^,\n]+,title=Docsworth%3A \d pages? to check::[^\n]+$/gm) ?? []).join("\n"), `seed ${seed}`).toBe(notes);
        for (const shown of [text, markdown]) {
          expect(/^\d+ more pages? \S+ named here: not everyone can see/m.test(shown), `seed ${seed}`).toBe(a.r.others > 0);
          expect(/^(\d+) changed alerts? links? to a page that isn't named here: /m.exec(shown)?.[1], `seed ${seed}`).toBe(a.r.alerts_unnamed?.toString());
        }

        for (const f of a.r.pages.flatMap((p) => p.files)) {
          expect(f.path, `seed ${seed}`).not.toBe("docs/sec");
          if (f.files !== undefined) reached.byFolder++;
        }

        reached.cases.add(json);
        if (toCheck(a.r).length) reached.named++;
        if (a.r.others) reached.counted++;
        if (a.r.pages.some((p) => p.updated)) reached.updated++;
        if (toCheck(a.r).some(isDeliberate)) reached.fails++;
        const alerts = a.r.pages.flatMap((p) => p.files.flatMap((f) => f.alerts ?? []));
        if (alerts.length) reached.byAlert++;
        if (alerts.some((x) => x.alert.includes("[restricted page]"))) reached.inAlert++;
        if (notes) reached.notes++;
      }
    }, 240_000);
  }

  it("was tried on each way a page is hidden, and on each place its name can be", () => {
    // Of RUNS cases, nearly all differ in what they report.
    expect(reached.cases.size).toBeGreaterThan(RUNS * 0.8);
    for (const how of HOW) expect(reached.hidden.get(how) ?? 0, how).toBeGreaterThan(0);
    const { cases: _, hidden: __, ...counts } = reached;
    for (const [what, n] of Object.entries(counts)) expect(n, what).toBeGreaterThan(RUNS / 12);
    // Seen with `--silent=false`.
    if (process.env.AFFECTED_SEEDS) console.log({ ...reached, cases: reached.cases.size });
  });
});

/** What the cases below had in them. */
const guessed = { cases: new Set<string>(), hidden: new Map<How, number>(), counted: 0, named: 0 };

/**
 * A change to alerts that link to hidden pages, open ones, none and out of here, in every way a link names a page: made with the
 * hidden pages `there`, or as if they had never been. They name nothing the change touches, which would be counted.
 */
async function guess(seed: number, there: boolean): Promise<{ r: Affected; out: string[] }> {
  const r = rng(seed);
  // Half have their rules in another repository than the pages', as a guess would.
  const [apart, siteMoves, rootMoves, named] = [r.chance(50), r.chance(30), r.chance(20), r.chance(70)];
  const config = (root: string, site: string) => `format: 1\nknowledge_root: ${root}\nsite_url: https://${site}.example.com/\nstatic_dirs: [static]\ngithub:\n  org: acme\n  repo: acme/shop\n${named ? "  default_branch: main\n" : ""}`;
  const how = () => r.pick(apart ? (["restricted", "invalid"] as const) : rootMoves ? HOW.filter((h) => h !== "closed") : HOW);
  const hidden = Array.from({ length: 3 }, (_, i) => ({ how: how(), id: `keys-${i}`, path: r.pick([`docs/sec/k${i}.md`, `docs/pub/k${i}.md`, `docs/docs/pub/open-${i}.md`]), slug: r.pick([undefined, `/private/k${i}`]), deprecated: r.chance(20) }));
  const open = Array.from({ length: 4 }, (_, i) => ({ id: `open-${i}`, path: `docs/pub/open-${i}.md`, slug: undefined, change: r.pick(["none", "none", "edit", "add"] as const), deprecated: r.chance(20) }));

  const link = () => {
    const what = r.pick(["open", "hidden", "hidden", "none", "out"] as const);
    const to = what === "open" ? r.pick(open) : what === "none" ? { id: "nowhere", path: "docs/sec/nowhere.md", slug: undefined } : r.pick(hidden);
    const route = to.slug ?? to.path.slice(4, -3);
    const folder = to.path.replace(/\/[^/]*$/, "");
    const url = r.pick([to.path, `https://github.com/acme/shop/blob/${r.pick(["main", "x", "x/docs", "fix/it"])}/${to.path}`, `https://raw.githubusercontent.com/acme/shop/main/${to.path}`, `https://${r.pick(["old", "new"])}.example.com${route}`, `https://old.example.com/${to.path.slice(5)}`, `https://kb.example.net/p/${to.id}`, `https://kb.example.net/r/kb/p/${to.id}`, `https://github.com/acme/shop/tree/main/${folder}`, `https://old.example.com/${folder.slice(5)}/`]);
    return what === "out" ? r.pick(["https://example.org/x", `https://github.com/acme/other/blob/main/${to.path}`, "README.md", "https://github.com/acme/shop/blob/main/README.md"]) : url;
  };
  const alerts = Array.from({ length: 12 }, (_, i) => ({ name: `Alert${i % 10}`, url: link(), changes: r.chance(60), file: r.pick(["rules/node.yml", "rules/more.yaml"]) }));
  const rules = (at: number) => Object.fromEntries(["rules/node.yml", "rules/more.yaml"].map((file) => [file, `groups:\n- name: g\n  rules:\n${alerts.flatMap((a, i) => (a.file === file ? `  - alert: ${a.name}\n    expr: up > ${a.changes ? at + i : i}\n    annotations: { runbook_url: ${JSON.stringify(a.url)} }\n` : [])).join("")}`]));

  const before: Record<string, string> = { ".knowledge/config.yaml": config("docs", "old"), CODEOWNERS: "/docs/ @acme/platform\n", "README.md": "# Shop\n" };
  const after: Record<string, string> = !apart && (siteMoves || rootMoves) ? { ".knowledge/config.yaml": config(rootMoves ? "docs/pub" : "docs", siteMoves ? "new" : "old") } : {};
  const gone: string[] = [];
  for (const p of open) {
    const fm = { id: p.id, title: `Page ${p.id}`, ...(p.deprecated ? { status: "deprecated" } : {}) };
    const added = p.change === "add" && !apart;
    (added ? after : before)[p.path] = page(fm, `Do ${p.id}.\n`);
    if (p.change === "edit" && !apart) after[p.path] = page(fm, `Do ${p.id}, and wait.\n`);
  }
  hidden.forEach((h, i) => {
    if (!there) return;
    guessed.hidden.set(h.how, (guessed.hidden.get(h.how) ?? 0) + 1);
    // Unlike any other page's text, so that git takes none for one that moved.
    const text = Array.from({ length: 12 }, (_, k) => `${"abcdefghijkl"[k]!.repeat(9 + i)} ${i}\n`).join("");
    const as = (fm: Record<string, unknown>) => page({ id: h.id, title: `The keys ${i}`, slug: h.slug, ...(h.deprecated ? { status: "deprecated" } : {}), ...fm }, text);
    const closed = { acl: "security" };
    before[h.path] = as(h.how === "invalid" ? { type: "nope" } : h.how === "closed" ? {} : closed);
    if (h.how === "closed") after[h.path] = as(closed);
    if (h.how === "opened") after[h.path] = as({});
    if (h.how === "opened elsewhere") after[`docs/pub/opened-${i}.md`] = as({ id: `opened-${i}` });
    if (h.how === "written again") after[`docs/pub/again-${i}.md`] = page({ id: h.id, title: `Again ${i}` }, "Anew.\n");
    if (["opened elsewhere", "taken away", "written again"].includes(h.how)) gone.push(h.path);
  });

  const roots = [0, 1].map(() => mkdtempSync(join(tmpdir(), "docsworth-affected-g-")));
  try {
    const [pages, code] = roots.map((root) => gitAt(root)) as [ReturnType<typeof gitAt>, ReturnType<typeof gitAt>];
    const changed = apart ? code : pages;
    pages.write(before);
    changed.write(rules(100));
    for (const g of apart ? [pages, code] : [pages]) g.commit("2026-10-15");
    changed.git(["checkout", "-q", "-b", "change"]);
    changed.remove(...gone);
    changed.write({ ...after, ...rules(200) });
    changed.commit("2026-10-20");
    const got = await affected(pages.root, { base: "main", now: NOW, ...(apart ? { code: code.root, repo: "acme/svc" } : {}) });
    const r0 = { ...got, base: "", head: "" };
    return { r: got, out: [JSON.stringify(r0, null, 1), formatAffected(got), markdownAffected(got), annotateAffected(got), failing(got) ?? ""] };
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
}

describe("a guess at a hidden page, by an alert's link", () => {
  for (let first = FROM; first < FROM + RUNS; first += PER_TEST) {
    const seeds = Array.from({ length: Math.min(PER_TEST, FROM + RUNS - first) }, (_, i) => first + i);
    it(`is told the same whether the page is there or not: seeds ${seeds[0]} to ${seeds.at(-1)}`, async () => {
      for (const seed of seeds) {
        const [is, isnt] = [await guess(seed, true), await guess(seed, false)];
        expect(is.out, `seed ${seed}`).toEqual(isnt.out);
        guessed.cases.add(is.out[0]!);
        if (is.r.alerts_unnamed) guessed.counted++;
        if (is.r.pages.length) guessed.named++;
      }
    }, 240_000);
  }

  it("was tried on each way a page is hidden", () => {
    // A report is short where little is open, so a few are alike.
    expect(guessed.cases.size).toBeGreaterThan(RUNS / 2);
    for (const how of HOW) expect(guessed.hidden.get(how) ?? 0, how).toBeGreaterThan(0);
    for (const what of ["counted", "named"] as const) expect(guessed[what], what).toBeGreaterThan(RUNS / 3);
    if (process.env.AFFECTED_SEEDS) console.log({ ...guessed, cases: guessed.cases.size });
  });
});
