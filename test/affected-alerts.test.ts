import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Affected, affected, type AffectedOptions, annotateAffected, failing, firstLines, formatAffected, isDeliberate, markdownAffected } from "../src/core/affected.js";
import { gitAt, type GitFixture } from "./git-fixture.js";
import { NOW, page } from "./helpers.js";

// `docsworth affected` on a change to alert rules: the page that a changed alert's runbook link leads to, and the
// notes on a pull request's own files. What it may say of pages not everyone sees is also in affected.property.test.ts.

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const CONFIG = "format: 1\nknowledge_root: docs\nsite_url: https://docs.example.com/\ngithub:\n  org: acme\n  repo: acme/shop\n";
const HOST = "https://github.com/acme/shop/blob/main";

interface Rule {
  alert: string;
  at?: number;
  link?: string | null;
  severity?: string;
  more?: string;
}
const rule = ({ alert, at = 80, link = `docs/${alert.toLowerCase()}.md`, severity = "page", more = "" }: Rule) =>
  `  - alert: ${/^\w+$/.test(alert) ? alert : JSON.stringify(alert)}\n    expr: used_percent{job="node"} > ${at}\n    for: 5m\n    labels:\n      severity: ${severity}\n${more}${link === null ? "" : `    annotations:\n      runbook_url: ${link}\n`}`;
const rules = (...of: Rule[]) => `groups:\n- name: node\n  rules:\n${of.map(rule).join("")}`;
const runbook = (id: string, fm: Record<string, unknown> = {}, body = "# Do this\n") => ({ [`docs/${id}.md`]: page({ id, title: `About ${id}`, ...fm }, body) });

/** A checkout on `change`, a branch of a main holding `files`. */
function checkout(files: Record<string, string>, config: string | null = CONFIG): GitFixture {
  const root = mkdtempSync(join(tmpdir(), "docsworth-affected-a-"));
  roots.push(root);
  const g = gitAt(root);
  g.write({ ...(config === null ? {} : { ".knowledge/config.yaml": config }), CODEOWNERS: "/docs/ @acme/platform\n", ...files });
  g.commit("2026-10-15");
  g.git(["checkout", "-q", "-b", "change"]);
  return g;
}
const change = (g: GitFixture, files: Record<string, string>, ...gone: string[]) => {
  g.remove(...gone);
  g.write(files);
  g.commit("2026-10-20");
};
const run = (g: GitFixture, opts: Partial<AffectedOptions> = {}, dir = g.root) => affected(dir, { base: "main", now: NOW, ...opts });
/** Each page's alerts, and what happened to each; a file it names is given as `path (sources)`. */
const linked = (r: Affected) =>
  Object.fromEntries(r.pages.map((p) => [p.path + (p.updated ? " *" : ""), p.files.flatMap((f) => f.alerts?.map((a) => `${a.alert} ${a.change}`) ?? `${f.path} (${f.named_in})`)]));
/** For each case, what it says of a rules file that goes from the first text to the second: every case is a file of one change, with a query of its own. */
async function said<K extends string>(cases: Record<K, [before: string, after: string]>): Promise<Record<K, Record<string, string[]>>> {
  const keys = Object.keys(cases) as K[];
  const side = (n: 0 | 1) => Object.fromEntries(keys.map((key, i) => [`rules/${i}.yml`, cases[key][n].replaceAll("used_percent", `used_${i}`)]));
  const g = checkout({ ...runbook("diskfull"), ...runbook("hostdown"), ...runbook("other"), ...side(0) });
  change(g, side(1));
  const r = await run(g);
  expect(r).toMatchObject({ others: 0 });
  expect(r).not.toHaveProperty("unread");
  const of = (i: number) => r.pages.flatMap((p) => p.files.filter((f) => f.path === `rules/${i}.yml`).map((f) => [p.path, f.alerts!.map((a) => `${a.alert} ${a.change}`)]));
  return Object.fromEntries(keys.map((key, i) => [key, Object.fromEntries(of(i))])) as Record<K, Record<string, string[]>>;
}

describe("the runbook of an alert a change touches", () => {
  it("is named for the one alert of twenty whose rule changed, and no other", async () => {
    const all = Array.from({ length: 20 }, (_, i) => ({ alert: `Alert${i}` }));
    const g = checkout({ ...Object.assign({}, ...all.map(({ alert }) => runbook(alert.toLowerCase()))), "rules/node.yml": rules(...all) });
    change(g, { "rules/node.yml": rules(...all.map((r, i) => (i === 7 ? { ...r, at: 90 } : r))) });
    expect(await run(g)).toEqual({
      base: g.git(["rev-parse", "main"]).trim(),
      head: g.git(["rev-parse", "HEAD"]).trim(),
      pages: [
        {
          id: "alert7",
          title: "About alert7",
          path: "docs/alert7.md",
          owner_team: "platform",
          status: "canonical",
          last_verified: "2026-10-15",
          updated: false,
          files: [{ path: "rules/node.yml", change: "changed", named_in: "alert", alerts: [{ alert: "Alert7", change: "changed" }] }],
        },
      ],
      others: 0,
    });
  });

  it("isn't for a rule laid out in another way, or moved in its file", async () => {
    const [disk, host] = [{ alert: "DiskFull" }, { alert: "HostDown" }];
    const before = rules(disk, host);
    const same: Record<string, string> = {
      comments: before.replaceAll("\n    for:", " # why\n    # and why\n    for:"),
      "line ends": before.replaceAll("\n", "\r\n"),
      order: rules(host, disk),
      "the order of keys": before.replace(/( {4}expr: .*\n)( {4}for: .*\n)/g, "$2$1"),
      quotes: before.replaceAll("for: 5m", "for: '5m'").replaceAll("severity: page", '"severity": "page"'),
      "a block of text": before.replaceAll(/expr: used_percent(.*) >/g, "expr: |\n        used_percent$1\n          >"),
      "spaces between an expression's words": before.replaceAll(" > ", "   >  "),
      "no spaces there": before.replaceAll(" > ", ">"),
      "a query's own comment": before.replaceAll(/expr: (.*) > 80/g, "expr: |\n        $1 # it's \"full\n        > 80 # of 100"),
      indentation: before.replaceAll("\n    ", "\n        ").replaceAll("  - alert", "  -     alert"),
      "an anchor": before.replace("      severity: page\n", "      &s severity: &p page\n").replace(/severity: page\n(?![\s\S]*severity: page)/, "severity: *p\n"),
      "merged keys": `x: &all\n  for: 5m\n  labels: { severity: page }\n${before.replaceAll("    for: 5m\n    labels:\n      severity: page\n", "    <<: *all\n")}`,
      "the group's name": before.replace("name: node", "name: hosts"),
      documents: `---\n# of its own\n---\n${before}`,
    };
    for (const [how, after] of Object.entries(same)) expect(after, how).not.toBe(before);
    const each = <T,>(what: Record<string, string>, to: (text: string) => T) => Object.fromEntries(Object.entries(what).map(([how, text]) => [how, to(text)]));
    expect(await said(each(same, (after) => [before, after]))).toEqual(each(same, () => ({})));
    // An annotation is prose: an apostrophe in it opens no quote.
    const told = (spaces: string) => before.replace("runbook_url:", `summary: It's nearly${spaces}full\n      runbook_url:`);
    expect(await said({ prose: [told(" "), told("  ")] })).toEqual({ prose: {} });
  });

  it("is for whatever else changes in the rule", async () => {
    const before = rules({ alert: "DiskFull" }, { alert: "HostDown" });
    const once = (from: string, to: string) => before.replace(from, to);
    const other: Record<string, string> = {
      expr: once("> 80", "> 90"),
      for: once("5m", "10m"),
      severity: once("severity: page", "severity: ticket"),
      "a label": once("severity: page", "severity: page\n      team: core"),
      "a query's end, in a comment now": before.replace(/expr: (.*) > 80/, "expr: '$1 # > 80'"),
      "an annotation": once("runbook_url:", "summary: Full\n      runbook_url:"),
      "a heading in the link": once("diskfull.md", "diskfull.md#clean"),
      "a key taken out": once("    for: 5m\n", ""),
    };
    // Spaces in what a query compares are part of it, in each kind of quote, after one that's escaped and at the start of one that isn't closed.
    const compares = (what: string, spaces: string) => once('job="node"', what.replace("_", spaces));
    const quoted = ['job="a_b"', "job='a_b'", "job=~`a_b`", 'job="it\\"s a_b"', 'job="a_b'];
    // A group's labels are its alerts' too.
    const group = once("name: node", "name: node\n  labels: { severity: page }");
    const spaced = Object.fromEntries(quoted.map((what) => [what, [compares(what, " "), compares(what, "  ")] as [string, string]]));
    // And a label is all it says.
    for (const label of ["on_call", "_oncall"]) quoted.push(label), (spaced[label] = [" ", "  "].map((spaces) => once("severity: page", `severity: page\n      team: "${label.replace("_", spaces)}"`)) as [string, string]);
    expect(await said({ ...Object.fromEntries(Object.entries(other).map(([what, after]) => [what, [before, after] as [string, string]])), ...spaced, group: [before, group] })).toEqual({
      ...Object.fromEntries([...Object.keys(other), ...quoted].map((what) => [what, { "docs/diskfull.md": ["DiskFull changed"] }])),
      group: { "docs/diskfull.md": ["DiskFull changed"], "docs/hostdown.md": ["HostDown changed"] },
    });
  });

  it("says which was added and which was removed, and the page left behind", async () => {
    const [disk, host] = [{ alert: "DiskFull" }, { alert: "HostDown" }];
    const got = await said({
      added: [rules(disk), rules(disk, host)],
      removed: [rules(disk, host), rules(host)],
      "removed, the last there was": [rules(disk), "groups: []\n"],
      // It's both: the page may still have the old name.
      "called something else": [rules(disk), rules({ alert: "DiskFilling", link: "docs/diskfull.md" })],
      "no link": [rules({ ...disk, link: null }), rules({ ...disk, link: null, at: 90 })],
      // The page it leads to now.
      "another link": [rules(disk), rules({ ...disk, link: "docs/other.md" })],
    });
    expect(got).toEqual({
      added: { "docs/hostdown.md": ["HostDown added"] },
      removed: { "docs/diskfull.md": ["DiskFull removed"] },
      "removed, the last there was": { "docs/diskfull.md": ["DiskFull removed"] },
      "called something else": { "docs/diskfull.md": ["DiskFilling added", "DiskFull removed"] },
      "no link": {},
      "another link": { "docs/other.md": ["DiskFull changed"] },
    });
  });

  it("tells two alerts with one name apart by their links, and counts one alert's rules as one", async () => {
    const [warn, page] = [
      { alert: "DiskFull", at: 80, severity: "warn" },
      { alert: "DiskFull", at: 90 },
    ];
    const other = { alert: "DiskFull", at: 95, link: "docs/other.md" };
    const on = (heading: string, at: number) => ({ alert: "DiskFull", at, link: `docs/diskfull.md#${heading}` });
    const got = await said({
      "both severities": [rules(warn, page), rules({ ...warn, at: 81 }, { ...page, at: 91 })],
      "a severity less": [rules(warn, page), rules(page)],
      "a severity more": [rules(page), rules(warn, page)],
      "the other less": [rules(page, other), rules(page)],
      "the other more": [rules(page), rules(page, other)],
      "the first of two": [rules(page, other), rules({ ...page, at: 91 }, other)],
      // Each is matched with the one that has its link, whatever their order.
      "one gone, one changed": [rules(page, other), rules({ ...other, at: 96 })],
      // Two places on one page: a rule changed and another came.
      "two headings": [rules(on("a", 1)), rules(on("a", 2), on("b", 3))],
    });
    const changed = { "docs/diskfull.md": ["DiskFull changed"] };
    expect(got).toEqual({
      "both severities": changed,
      "a severity less": changed,
      "a severity more": changed,
      "the other less": { "docs/other.md": ["DiskFull removed"] },
      "the other more": { "docs/other.md": ["DiskFull added"] },
      "the first of two": changed,
      "one gone, one changed": { "docs/diskfull.md": ["DiskFull removed"], "docs/other.md": ["DiskFull changed"] },
      "two headings": changed,
    });
  });

  it("reads the operator's rules and Grafana's as `docsworth alerts` does", async () => {
    const operator = (at: number) => `kind: PrometheusRule\nspec:\n${rules({ alert: "DiskFull", at }, { alert: "HostDown" }).replace(/^/gm, "  ").trimEnd()}\n`;
    const grafana = (at: number) =>
      `apiVersion: 1\ngroups:\n- name: node\n  folder: Ops\n  rules:\n${["diskfull", "hostdown"].map((title, i) => `  - uid: u${i}\n    title: ${title}\n    data:\n    - refId: A\n      model: { expr: used, params: [${i ? 80 : at}] }\n    annotations:\n      runbook_url: https://kb.internal/p/{{ $labels.alertname }}\n`).join("")}`;
    expect(await said({ operator: [operator(80), operator(90)], grafana: [grafana(80), grafana(90)] })).toEqual({ operator: { "docs/diskfull.md": ["DiskFull changed"] }, grafana: { "docs/diskfull.md": ["diskfull changed"] } });
    // UTF-16, by its mark.
    const g = checkout(runbook("diskfull"));
    const wide = (at: number) => writeFileSync(join(g.root, "rules.yml"), Buffer.from(`\ufeff${rules({ alert: "DiskFull", at })}`, "utf16le"));
    wide(80);
    g.commit("2026-10-16");
    wide(90);
    g.commit("2026-10-17");
    expect(linked(await run(g, { base: "HEAD~1" }))).toEqual({ "docs/diskfull.md": ["DiskFull changed"] });
  });

  it("follows a rules file that moves, and a rule that moves to another", async () => {
    const [disk, host] = [{ alert: "DiskFull" }, { alert: "HostDown" }];
    const many = Array.from({ length: 9 }, (_, i) => ({ alert: `Alert${i}`, link: null }));
    const g = checkout({ ...runbook("diskfull"), ...runbook("hostdown"), "rules/node.yml": rules(...many, disk, host), "rules/more.yaml": rules({ alert: "More", link: null }) });
    change(g, { "alerts/node.yml": rules(...many, disk, host) }, "rules/node.yml");
    expect(linked(await run(g))).toEqual({});
    change(g, { "alerts/node.yml": rules(...many, { ...disk, at: 90 }, host) });
    let r = await run(g);
    expect(linked(r)).toEqual({ "docs/diskfull.md": ["DiskFull changed"] });
    expect(r.pages[0]!.files[0]).toMatchObject({ path: "alerts/node.yml", change: "changed" });
    // HostDown goes to the other file as it was.
    change(g, { "alerts/node.yml": rules(...many, disk), "rules/more.yaml": rules({ alert: "More", link: null }, host) });
    expect(linked(await run(g))).toEqual({});
    // Copied there, it's a new one.
    change(g, { "alerts/node.yml": rules(...many, disk, host) });
    r = await run(g);
    expect(linked(r)).toEqual({ "docs/hostdown.md": ["HostDown added"] });
    expect(r.pages[0]!.files[0]!.path).toBe("rules/more.yaml");
    // Whichever of the two files comes first.
    change(g, { "aa.yml": rules({ alert: "More", link: null }, disk), "alerts/node.yml": rules(...many, disk, { ...host, at: 90 }) });
    r = await run(g, { base: "HEAD~1" });
    expect(linked(r)).toEqual({ "docs/diskfull.md": ["DiskFull added"], "docs/hostdown.md": ["HostDown changed"] });
    expect(r.pages[0]!.files[0]!.path).toBe("aa.yml");
  });

  it("reads .yml and .yaml files alone: one turned off by its name has no alerts any more", async () => {
    const text = rules({ alert: "DiskFull" });
    const g = checkout({ ...runbook("diskfull"), "a.yml": text, "b.json": "{}\n", "c.yml.tmpl": "\n" });
    change(g, { "b.json": JSON.stringify({ groups: [{ rules: [{ alert: "DiskFull", annotations: { runbook_url: "docs/diskfull.md" } }] }] }), "c.yml.tmpl": text });
    expect(await run(g)).toMatchObject({ pages: [], others: 0 });
    change(g, { "a.yml.off": text }, "a.yml", "c.yml.tmpl");
    expect((await run(g)).pages.map((p) => p.files)).toEqual([[{ path: "a.yml", change: "moved", to: "a.yml.off", named_in: "alert", alerts: [{ alert: "DiskFull", change: "removed" }] }]]);
    // And back on.
    expect((await run(g, { base: "HEAD" })).pages).toEqual([]);
    const off = g.git(["rev-parse", "HEAD"]).trim();
    change(g, { "a.yml": text }, "a.yml.off");
    expect((await run(g, { base: off })).pages.map((p) => p.files)).toEqual([[{ path: "a.yml.off", change: "moved", to: "a.yml", named_in: "alert", alerts: [{ alert: "DiskFull", change: "added" }] }]]);
    change(g, {}, "a.yml");
    expect((await run(g)).pages.map((p) => p.files)).toEqual([[{ path: "a.yml", change: "removed", named_in: "alert", alerts: [{ alert: "DiskFull", change: "removed" }] }]]);
  });

  it("is as deliberate as `sources`: listed before pages that only mention the file, kept by `sourcesOnly`, and beside `sources` that name it too", async () => {
    const g = checkout({
      ...runbook("a", {}, "See `rules/node.yml`.\n"),
      ...runbook("b", {}, "See `rules/node.yml`.\n"),
      ...runbook("c", { sources: [{ repo: "acme/shop", path: "rules/node.yml", commit: "a".repeat(40) }] }),
      "rules/node.yml": rules({ alert: "DiskFull", link: "docs/b.md" }, { alert: "HostDown", link: "docs/c.md" }),
    });
    change(g, { "rules/node.yml": rules({ alert: "DiskFull", link: "docs/b.md", at: 90 }, { alert: "HostDown", link: "docs/c.md", at: 90 }) });
    const r = await run(g);
    expect(Object.entries(linked(r))).toEqual([
      ["docs/b.md", ["rules/node.yml (text)", "DiskFull changed"]],
      ["docs/c.md", ["rules/node.yml (sources)", "HostDown changed"]],
      ["docs/a.md", ["rules/node.yml (text)"]],
    ]);
    expect(r.pages.map(isDeliberate)).toEqual([true, true, false]);
    expect(linked(await run(g, { sourcesOnly: true }))).toEqual({ "docs/b.md": ["DiskFull changed"], "docs/c.md": ["rules/node.yml (sources)", "HostDown changed"] });
  });

  it("is listed as updated where the change edits it, and left out where it's new with the alert or deprecated", async () => {
    const g = checkout({ ...runbook("diskfull"), ...runbook("old", { status: "deprecated" }), "rules/node.yml": rules({ alert: "DiskFull" }, { alert: "Old" }) });
    change(g, { ...runbook("diskfull", {}, "# At 90\n"), ...runbook("hostdown"), "rules/node.yml": rules({ alert: "DiskFull", at: 90 }, { alert: "Old", at: 90 }, { alert: "HostDown" }) });
    const r = await run(g);
    expect(linked(r)).toEqual({ "docs/diskfull.md *": ["DiskFull changed"] });
    expect(r.others).toBe(0);
  });

  it("is found from the rules of another repository, in the pages' one: by its address on GitHub, its route, its id or its path", async () => {
    const all = { address: `${HOST}/docs/address.md`, route: "https://docs.example.com/route", id: "https://kb.internal/p/id", path: "docs/path.md" };
    const pages = checkout({ ...Object.assign({}, ...Object.keys(all).map((id) => runbook(id))), ...runbook("mine", {}, "See `rules/node.yml`.\n") });
    const of = (at: number) => rules(...Object.entries(all).map(([alert, link]) => ({ alert, link, at })), { alert: "Theirs", link: "https://github.com/acme/cart/blob/main/docs/path.md", at }, { alert: "Gone", link: "docs/gone.md", at });
    // The code's repository has a page by one of those names too, and a config: neither is read.
    const code = checkout({ "rules/node.yml": of(80), ...runbook("path", { title: "Not this" }) }, CONFIG.replace("knowledge_root: docs", "knowledge_root: rules"));
    change(code, { "rules/node.yml": of(90) });
    const opts = { code: code.root, repo: "acme/cart" };
    const all4 = { "docs/address.md": ["address changed"], "docs/id.md": ["id changed"], "docs/path.md": ["path changed"], "docs/route.md": ["route changed"] };
    const r = await run(pages, opts);
    expect(linked(r)).toEqual(all4);
    expect(r).toMatchObject({ others: 0, head: code.git(["rev-parse", "HEAD"]).trim() });
    expect(r.pages.map((p) => p.title)).not.toContain("Not this");
    // In local mode the pages' repository is known by its own `origin`, not the code's.
    pages.git(["remote", "add", "origin", "https://github.com/acme/shop.git"]);
    code.git(["remote", "add", "origin", "https://github.com/acme/cart.git"]);
    pages.write({ ".knowledge/config.yaml": CONFIG.replace("  repo: acme/shop\n", "") });
    expect(linked(await run(pages, opts))).toEqual(all4);
  });
});

describe("a rules file that can't be compared", () => {
  const PAGES = { ...runbook("diskfull"), ...runbook("hostdown") };
  const [disk, host] = [{ alert: "DiskFull" }, { alert: "HostDown" }];
  const BROKEN = `${rules(disk)}---\n${rules(host)}  - alert: [\n`;

  it("is passed over and said, now or before the change: what isn't read of it would pass for removed or added", async () => {
    for (const [before, after, why] of [
      [`${rules(disk)}---\n${rules(host)}`, BROKEN, /^isn't valid YAML at line \d+$/],
      [BROKEN, `${rules(disk)}---\n${rules(host)}`, /^isn't valid YAML at line \d+ \(before the change\)$/],
      // With nothing left in it that says it holds alerts, on either side.
      [rules(disk), "groups: [\n", /^isn't valid YAML at line \d+$/],
      ["groups: [\n", rules(disk), /^isn't valid YAML at line \d+ \(before the change\)$/],
      // A query's own templates don't make it one.
      [rules(disk), `${rules({ ...disk, at: 90 })}    annotations:\n      summary: "{{ $labels.instance }} is at {{ .Value }}"\n      x: [\n`, /^isn't valid YAML at line \d+/],
      [`${rules(disk)}# ${"x".repeat(2 << 20)}\n`, rules(disk, host), /^has a YAML document over 2 MB: .* \(before the change\)$/],
      [rules(disk), `${rules(disk, host)}${"\n".repeat(20 << 20)}`, /^is over 20 MB, or git doesn't have it here$/],
    ] as const) {
      const g = checkout({ ...PAGES, "rules/node.yml": before, "rules/other.yml": rules({ alert: "Other", link: "docs/hostdown.md" }) });
      change(g, { "rules/node.yml": after, "rules/other.yml": rules({ alert: "Other", link: "docs/hostdown.md", at: 90 }) });
      const r = await run(g);
      // The others are read all the same.
      expect(linked(r), String(why)).toEqual({ "docs/hostdown.md": ["Other changed"] });
      expect(r.unread).toEqual([{ path: "rules/node.yml", why: expect.stringMatching(why) }]);
    }
  }, 60_000);

  it("is said of one that's a symbolic link, or was one: the text git has of it is only where it leads", async () => {
    const g = checkout({ ...PAGES, "rules/node.yml": rules(disk, host) });
    symlinkSync("node.yml", join(g.root, "rules/now.yml"));
    g.commit("2026-10-16");
    expect((await run(g)).unread).toEqual([{ path: "rules/now.yml", why: "is a symbolic link" }]);
    const base = g.git(["rev-parse", "HEAD"]).trim();
    g.remove("rules/now.yml");
    change(g, { "rules/now.yml": rules(disk, host) });
    expect(await run(g, { base })).toMatchObject({ pages: [], others: 0, unread: [{ path: "rules/now.yml", why: "is a symbolic link (before the change)" }] });
  });

  it("is said of one that git doesn't have as it was, as in a partial clone", async () => {
    const g = checkout({ ...PAGES, "rules/node.yml": rules(disk, host) });
    const id = g.git(["rev-parse", "main:rules/node.yml"]).trim();
    change(g, { "rules/node.yml": rules({ ...disk, at: 90 }, host) });
    rmSync(join(g.root, ".git/objects", id.slice(0, 2), id.slice(2)));
    expect(await run(g)).toMatchObject({ pages: [], others: 0, unread: [{ path: "rules/node.yml", why: "is over 20 MB, or git doesn't have it here (before the change)" }] });
  });

  it("isn't said of a Helm template, which is no YAML until it's rendered: every change to a chart would say it again", async () => {
    const chart = (at: number) => `{{- if .Values.alerts }}\nkind: PrometheusRule\nmetadata: { name: {{ .Release.Name }} }\nspec:\n${rules({ ...disk, at }).replace(/^/gm, "  ").trimEnd()}\n{{- end }}\n`;
    const named = (at: number) => `kind: PrometheusRule\nmetadata:\n  name: {{ include "x.name" . }}-rules\nspec:\n${rules({ ...disk, at }).replace(/^/gm, "  ")}`;
    // No alerts in it: what binds a role to groups, by rules.
    const role = (verb: string) => `kind: Role\nrules:\n{{- range .Values.groups }}\n- verbs: [${verb}]\n{{- end }}\ngroups: []\n`;
    const files = (at: number, verb: string) => ({ "chart/templates/alerts.yaml": chart(at), "chart/templates/more.yaml": named(at), "chart/templates/role.yaml": role(verb), "chart/templates/deploy.yaml": `{{ include "x" . }}\n# ${verb}\n` });
    const g = checkout({ ...PAGES, ...files(80, "get") });
    change(g, files(90, "list"));
    expect(await run(g)).toEqual({ base: expect.any(String), head: expect.any(String), pages: [], others: 0 });
    // Rendered in the change, or made a template by it: neither side can be told from the other.
    change(g, { "chart/templates/alerts.yaml": rules(disk) });
    expect(await run(g)).toEqual({ base: expect.any(String), head: expect.any(String), pages: [], others: 0 });
    // One that is YAML as it stands is read.
    const plain = (at: number) => rules(disk).replace("> 80", `> {{ .Values.disk | default ${at} }}`);
    change(g, { "chart/templates/plain.yaml": plain(80) });
    change(g, { "chart/templates/plain.yaml": plain(90) });
    expect(linked(await run(g, { base: "HEAD~1" }))).toEqual({ "docs/diskfull.md": ["DiskFull changed"] });
  });

  it("isn't said of YAML that holds no alerts, whatever its state", async () => {
    const g = checkout({ ...PAGES, "chart/deploy.yaml": "{{ include x }}\n" });
    change(g, { "chart/deploy.yaml": "a: [\n{{ include y }}\n", "ci.yml": "rules: [ [ \n" });
    expect(await run(g)).not.toHaveProperty("unread");
  });
});

describe("a runbook that not everyone can see", () => {
  const closed = { acl: "security" };
  const before = (link: string, at = 80) => ({ "rules/node.yml": rules({ alert: "KeysLeaked", link, at }) });
  const after = (link: string) => before(link, 90);

  /** The report but for the commits' ids. */
  const told = async (g: GitFixture, opts: Partial<AffectedOptions> = {}) => ({ ...(await run(g, opts)), base: "", head: "" });
  const unnamed = (n: number) => ({ base: "", head: "", pages: [], others: 0, alerts_unnamed: n });
  const HERE = {
    address: `${HOST}/docs/sec/keys.md`,
    "an address on a branch": "https://github.com/acme/shop/blob/fix/keys/docs/sec/keys.md#rotate",
    "a raw address": "https://raw.githubusercontent.com/acme/shop/main/docs/sec/keys.md",
    path: "docs/sec/keys.md",
    route: "https://docs.example.com/sec/keys",
    "a route with its ending": "https://docs.example.com/sec/keys.md",
    "its id": "https://kb.internal/p/sec-keys",
    "its id, on a server of several": "https://kb.internal/r/kb/p/sec-keys",
    "its folder": `https://github.com/acme/shop/tree/main/docs/sec`,
    "its folder on the docs site": "https://docs.example.com/sec/",
  };

  it("reads the same as one that isn't there, whatever keeps it from being named and however the link names it: the alert is counted", async () => {
    const keys = (fm: Record<string, unknown>) => ({ "docs/sec/keys.md": page({ id: "sec-keys", title: "The keys", ...fm }, "# Rotate\n") });
    const links = (at: number) => ({ "rules/node.yml": rules(...Object.entries(HERE).map(([alert, link]) => ({ alert, link, at }))) });
    for (const [what, was, is] of [
      ["isn't there", {}, {}],
      ["restricted", keys(closed), {}],
      ["restricted and deprecated", keys({ ...closed, status: "deprecated" }), {}],
      ["can't be read", keys({ type: "nope" }), {}],
      ["opened by the change", keys(closed), keys({})],
      ["added, restricted", {}, keys(closed)],
    ] as [string, Record<string, string>, Record<string, string>][]) {
      const g = checkout({ ...runbook("open"), ...was, ...links(80) });
      change(g, { ...is, ...links(90) });
      expect(await told(g), what).toEqual(unnamed(Object.keys(HERE).length));
    }
    // Nor one that git doesn't have yet.
    const g = checkout({ ...runbook("open"), ...links(80) });
    change(g, links(90));
    g.write(keys({}));
    expect(await told(g)).toEqual(unnamed(Object.keys(HERE).length));
  }, 60_000);

  it("is counted with the alerts, and with the pages only where it names the change itself", async () => {
    const g = checkout({ ...runbook("sec-keys", closed, "See `rules/node.yml`.\n"), ...before("docs/sec-keys.md") });
    change(g, after("docs/sec-keys.md"));
    expect(await told(g)).toEqual({ ...unnamed(1), others: 1 });
    change(g, runbook("sec-keys", closed, "Rotate.\n"));
    expect(await told(g)).toEqual(unnamed(1));
  });

  it("counts an alert once, by its file, its name and its link, and none that leads to an open page, out of here or nowhere", async () => {
    const more = (at: number): Record<string, string> => ({
      "a.yml": rules({ alert: "A", link: "docs/x.md", at }, { alert: "A", link: "docs/x.md", at, severity: "warn" }, { alert: "A", link: "docs/y.md", at }, { alert: "B", link: "docs/x.md", at }),
      "b.yml": rules({ alert: "A", link: "docs/x.md", at }),
    });
    const fine = (at: number): Record<string, string> => ({
      "c.yml": rules(
        ...["docs/old.md", "docs/new.md", "docs/edited.md", "https://example.com/docs/x.md", "https://github.com/acme/other/blob/main/docs/x.md", `${HOST}/README.md`, `${HOST}/nowhere.md`, "https://docs.example.com/guides", "x.md", "{{ $labels.x }}"].map((link, i) => ({ alert: `F${i}`, link: JSON.stringify(link), at })),
        { alert: "None", link: null, at },
      ),
    });
    const pages = { ...runbook("old", { status: "deprecated" }), ...runbook("edited"), "docs/guides/a.md": page({ id: "a" }), "README.md": "# Shop\n" };
    const g = checkout({ ...pages, ...more(80), ...fine(80) });
    change(g, { ...more(90), ...fine(90), ...runbook("edited", {}, "# At 90\n"), ...runbook("new") });
    const r = await run(g);
    expect(linked(r)).toEqual({ "docs/edited.md *": ["F2 changed"] });
    expect(r).toMatchObject({ others: 0, alerts_unnamed: 4 });
    change(g, more(80));
    expect(await run(g)).not.toHaveProperty("alerts_unnamed");
  });

  it("doesn't stand in the way of an open one that the same address can name", async () => {
    // A file of the branch `x`, or of `x/docs`.
    const link = "https://github.com/acme/shop/blob/x/docs/docs/pub/open.md";
    for (const hidden of [{ "docs/docs/pub/open.md": page({ id: "sec-keys", ...closed }) }, {}] as Record<string, string>[]) {
      const g = checkout({ "docs/pub/open.md": page({ id: "open" }), ...hidden, ...before(link) });
      change(g, after(link));
      const r = await told(g);
      expect(linked(r)).toEqual({ "docs/pub/open.md": ["KeysLeaked changed"] });
      expect(r).not.toHaveProperty("alerts_unnamed");
    }
  });

  it("leaves the runbook that everyone can see named, though its text names one they can't", async () => {
    const g = checkout({ ...runbook("sec-keys", closed), ...runbook("open", {}, "First [the keys](sec-keys.md).\n"), ...before("docs/open.md") });
    change(g, after("docs/open.md"));
    expect(linked(await run(g))).toEqual({ "docs/open.md": ["KeysLeaked changed"] });
  });

  it("isn't named where the change opens it: edited, moved, or written again elsewhere with its id", async () => {
    const long = "Then wait.\n".repeat(30);
    const g = checkout({ ...runbook("sec-keys", closed, long), ...before("https://kb.internal/p/sec-keys") });
    change(g, { ...runbook("sec-keys", {}, long), ...after("https://kb.internal/p/sec-keys") });
    expect(await told(g)).toEqual(unnamed(1));
    change(g, { "docs/moved.md": page({ id: "sec-keys", title: "Moved" }, long) }, "docs/sec-keys.md");
    expect(await told(g)).toEqual(unnamed(1));
    change(g, { "docs/moved.md": page({ id: "sec-keys", title: "Again" }, "# New\n") });
    expect(await told(g)).toEqual(unnamed(1));
    // Out of the pages' folder, by the config.
    change(g, { "kb/open.md": page({ id: "open" }), ".knowledge/config.yaml": CONFIG.replace("knowledge_root: docs", "knowledge_root: kb"), CODEOWNERS: "* @acme/platform\n" });
    expect(await told(g)).toEqual(unnamed(1));
  });

  it("isn't there once the change moves it or takes it away, as an open one isn't; in a repository the config no longer names, it isn't here", async () => {
    const long = "Then wait.\n".repeat(30);
    for (const fm of [closed, {}])
      for (const [what, link, then, gone, n] of [
        ["moved", "docs/keys.md", runbook("keys-b", { id: "keys", title: "About keys", ...fm }, long), ["docs/keys.md"], 1],
        ["taken away", "https://docs.example.com/keys", {}, ["docs/keys.md"], 1],
        ["another repository", `${HOST}/docs/keys.md`, { ".knowledge/config.yaml": CONFIG.replace("acme/shop", "acme/store") }, [], undefined],
        ["another docs site", "https://docs.example.com/keys", { ".knowledge/config.yaml": CONFIG.replace("docs.example", "new.example") }, [], undefined],
      ] as const) {
        const g = checkout({ ...runbook("keys", fm, long), ...before(link) });
        change(g, { ...then, ...after(link) }, ...gone);
        expect(await told(g), `${what} ${JSON.stringify(fm)}`).toEqual({ base: "", head: "", pages: [], others: 0, ...(n && { alerts_unnamed: n }) });
      }
  }, 60_000);

  it("isn't told by an alert's name, or a rules file's: each is redacted as a title is, by the config before the change too", async () => {
    const names = ["Not sec-keys", "See docs/sec-keys.md", "[Was](https://old.example.com/private/rotate)", "[Is](https://docs.example.com/private/rotate)", "Fine"];
    const of = (at: number) => rules(...names.map((alert) => ({ alert, link: "docs/open.md", at })));
    const g = checkout({ ...runbook("sec-keys", { ...closed, slug: "/private/rotate" }), ...runbook("open"), "rules/sec-keys.yml": of(80), "rules/sec-keys-b.yml": "a: 1\n" }, CONFIG.replace("docs.example", "old.example"));
    change(g, { ".knowledge/config.yaml": CONFIG, "rules/sec-keys.yml": of(90), "rules/docs/sec-keys.md.yml": `${of(80)}  - alert: [\n` });
    const r = await run(g);
    expect(r.pages.map((p) => p.files)).toEqual([[{ path: "[restricted page]", change: "changed", named_in: "alert", alerts: [...Array.from({ length: 4 }, () => "[restricted page]"), "Fine"].map((alert) => ({ alert, change: "changed" })) }]]);
    expect(r.unread).toEqual([{ path: "[restricted page]", why: expect.stringMatching(/^isn't valid YAML/) }]);
    for (const text of [JSON.stringify(r), formatAffected(r), markdownAffected(r), annotateAffected(r)]) expect(text).not.toMatch(/sec-keys|private/);
    // A note goes on a file by its name, and this one's isn't told.
    expect(annotateAffected(r)).toBe("");
  });
});

const NONE: Affected = { base: "", head: "", pages: [], others: 0 };
const one = (fm: Partial<Affected["pages"][number]> = {}): Affected["pages"][number] => ({ id: "a", title: "A", path: "docs/a.md", owner_team: "platform", status: "canonical", last_verified: "2026-10-15", updated: false, files: [{ path: "x.sh", change: "changed", named_in: "text" }], ...fm });

describe("the report", () => {
  it("says which alerts link to a page and what happened to each, five of them at most", () => {
    const alerts = (n: number) => Array.from({ length: n }, (_, i) => ({ alert: `A${i}`, change: (["changed", "added", "removed"] as const)[i % 3]! }));
    const file = (n: number) => ({ path: "rules/node.yml", change: "changed" as const, named_in: "alert" as const, alerts: alerts(n) });
    const of = (n: number) => ({ ...NONE, pages: [one({ files: [file(n)] })] });
    expect(formatAffected(of(1)).split("\n").at(-1)).toBe("  rules/node.yml: changed, linked by alert A0");
    expect(formatAffected(of(5)).split("\n").at(-1)).toBe("  rules/node.yml: changed, linked by alerts A0 (changed), A1 (added), A2 (removed), A3 (changed), A4 (added)");
    expect(formatAffected(of(7)).split("\n").at(-1)).toBe("  rules/node.yml: changed, linked by alerts A0 (changed), A1 (added), A2 (removed), A3 (changed), A4 (added) and 2 more");
    // What happened to the file isn't said again of each alert, where it's what happened to them all.
    const all = (change: "changed" | "added", ...of: ("changed" | "added")[]) => formatAffected({ ...NONE, pages: [one({ files: [{ path: "r.yml", change, named_in: "alert", alerts: of.map((c, i) => ({ alert: `A${i}`, change: c })) }] })] }).split("\n").at(-1);
    expect(all("changed", "changed", "changed")).toBe("  r.yml: changed, linked by alerts A0, A1");
    expect(all("added", "added")).toBe("  r.yml: added, linked by alert A0");
    expect(all("changed", "added")).toBe("  r.yml: changed, linked by alert A0 (added)");
    expect(markdownAffected(of(2)).split("\n").at(-1)).toBe("  - `rules/node.yml`: changed, linked by alerts `A0` (changed), `A1` (added)");
  });

  it("says how many alerts lead to a page it doesn't name, and nothing of which", () => {
    const [one_, two] = ["1 changed alert links to", "2 changed alerts link to"].map((n) => `${n} a page that isn't named here: not everyone can see it, \`docsworth lint\` can't read it, or it isn't there.`);
    expect(formatAffected({ ...NONE, alerts_unnamed: 1 })).toBe(one_);
    expect(formatAffected({ ...NONE, others: 1, alerts_unnamed: 2 })).toBe(`1 more page isn't named here: not everyone can see it, or \`docsworth lint\` can't read it.\n\n${two}`);
    expect(markdownAffected({ ...NONE, alerts_unnamed: 2 })).toBe(`### Pages that describe what this change touches\n\n${two}`);
    expect(annotateAffected({ ...NONE, alerts_unnamed: 2 })).toBe("");
  });

  it("gives an alert's name as text alone, on one line", () => {
    const name = "`x` @acme/all [y](https://evil.example)\n# H\u001b[2J\u202e";
    const r = { ...NONE, pages: [one({ files: [{ path: "r.yml", change: "changed", named_in: "alert", alerts: [{ alert: name, change: "added" }] }] })] };
    expect(markdownAffected(r).split("\n").at(-1)).toBe("  - `r.yml`: changed, linked by alert `` `x` @acme/all [y](https://evil.example)\\x0a# H\\x1b[2J\\u202e `` (added)");
    expect(formatAffected(r).split("\n")).toHaveLength(4);
  });
});

/** What GitHub's runner reads of a step's output: a command is a line that starts with `::`, or has `##[` anywhere (its ActionCommand.cs). */
function commands(output: string) {
  const undo = (text: string, codes: string) => text.replace(new RegExp(`%(${codes})`, "g"), (c) => decodeURIComponent(c));
  return output.split(/\r\n|\r|\n/).map((line) => {
    const m = /^::(\w+) (.*?)::(.*)$/.exec(line);
    if (!m) throw new Error(`not a command: ${line}`);
    const properties = m[2]!.split(",").map((p) => [p.slice(0, p.indexOf("=")), undo(p.slice(p.indexOf("=") + 1), "25|0D|0A|3A|2C")]);
    return { command: m[1], ...Object.fromEntries(properties), message: undo(m[3]!, "25|0D|0A") } as { command: string; file: string; line?: string; title: string; message: string };
  });
}

describe("notes on a pull request's files", () => {
  it("are one a file, with each page left to check and why, on the file as it's called now", () => {
    const r: Affected = {
      ...NONE,
      others: 3,
      pages: [
        one({ title: "Disk", path: "docs/disk.md", files: [{ path: "r.yml", change: "changed", named_in: "sources" }, { path: "r.yml", change: "changed", named_in: "alert", alerts: [{ alert: "D", change: "changed" }] }] }),
        one({ title: "Host", path: "docs/host.md", status: "draft", files: [{ path: "r.yml", change: "changed", named_in: "text" }, { path: "a.sh", change: "moved", to: "b.sh", named_in: "text" }, { path: "gone.sh", change: "removed", named_in: "text" }] }),
        one({ title: "Done", updated: true }),
      ],
    };
    expect(annotateAffected(r)).toBe(
      [
        "::notice file=r.yml,title=Docsworth%3A 2 pages to check::Disk: names it in its sources and is the runbook of alert D, so check it's still right (docs/disk.md, verified 2026-10-15)%0AHost: mentions it in its text, so check it's still right (docs/host.md, a draft)",
        "::notice file=b.sh,title=Docsworth%3A 1 page to check::Host: names its old path, so check it's still right (docs/host.md, a draft)",
      ].join("\n"),
    );
    expect(annotateAffected({ ...NONE, others: 2 })).toBe("");
  });

  it("name the alerts whose runbook a page is, five at most, and the folder a page names", () => {
    const say = (...files: Affected["pages"][number]["files"]) => commands(annotateAffected({ ...NONE, pages: [one({ files })] }))[0]!.message;
    const alerts = (n: number) => Array.from({ length: n }, (_, i) => ({ alert: `A${i}`, change: "changed" as const }));
    const rules = (n: number) => ({ path: "r.yml", change: "changed" as const, named_in: "alert" as const, alerts: alerts(n) });
    expect(say(rules(2))).toBe("A: is the runbook of alerts A0, A1, so check it's still right (docs/a.md, verified 2026-10-15)");
    expect(say(rules(7))).toMatch(/^A: is the runbook of alerts A0, A1, A2, A3, A4 and 2 more, so check/);
    expect(say({ path: "services/pay", change: "changed", named_in: "sources", files: 3, first: "services/pay/a.ts" })).toBe("A: names services/pay/ in its sources, so check it's still right (docs/a.md, verified 2026-10-15)");
    // Twice in one way, once said: it moved, and the page has its old path in both.
    expect(say({ path: "a.sh", change: "moved", to: "b.sh", named_in: "sources" }, { path: "c.sh", change: "moved", to: "b.sh", named_in: "text" })).toMatch(/^A: names its old path, so/);
  });

  it("are ten at most, as GitHub shows no more of a step, and the last says how many are left; five pages in each", () => {
    const of = (files: number, pages = 1) => ({ ...NONE, pages: Array.from({ length: pages }, (_, p) => one({ title: `P${p}`, path: `docs/${p}.md`, files: Array.from({ length: files }, (_, i) => ({ path: `f${i}.sh`, change: "changed" as const, named_in: "text" as const })) })) });
    expect(commands(annotateAffected(of(10)))).toHaveLength(10);
    expect(annotateAffected(of(10))).not.toContain("more");
    const eleven = commands(annotateAffected(of(11)));
    expect(eleven).toHaveLength(10);
    expect(eleven.map((c) => c.message.split("\n").slice(1))).toEqual([...Array.from({ length: 9 }, () => []), ["1 more changed file has pages to check: this run's summary lists them"]]);
    expect(commands(annotateAffected(of(12)))[9]!.message).toContain("\n2 more changed files have pages to check");
    const [five, six] = [5, 6].map((n) => commands(annotateAffected(of(1, n)))[0]!);
    expect(five!.message.split("\n")).toHaveLength(5);
    expect(six).toMatchObject({ title: "Docsworth: 6 pages to check" });
    expect(six!.message.split("\n").slice(4)).toEqual(["P4: mentions it in its text, so check it's still right (docs/4.md, verified 2026-10-15)", "and 1 more page"]);
  });

  it("are on the first line the change touches of the file as it is now, and on none where there's none or git can't say", async () => {
    const text = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${i + from} of it\n`).join("");
    const names = ["edited", "cut", "cut-top", "moved", "moved-edited", "lost", "new", "bytes"];
    const g = checkout({ ...runbook("a", {}, names.map((n) => `Run \`run/${n}.sh\`.\n`).join("\n")), ...Object.fromEntries(names.filter((n) => n !== "new").map((n) => [`run/${n}.sh`, `${n}\n${text(30)}`])) });
    const lost = g.git(["rev-parse", "main:run/lost.sh"]).trim();
    writeFileSync(join(g.root, "run/bytes.sh"), Buffer.from([1, 0, 2]));
    change(g, {
      "run/edited.sh": `edited\n${text(11)}CHANGED\n${text(8, 13)}CHANGED\n${text(9, 22)}`,
      "run/cut.sh": `cut\n${text(4)}${text(20, 11)}`,
      "run/cut-top.sh": text(30),
      "run/new.sh": text(3),
      "run/lost.sh": "gone\n",
      "ops/moved.sh": `moved\n${text(30)}`,
      "ops/moved-edited.sh": `moved-edited\n${text(30)}more\n`,
    }, "run/moved.sh", "run/moved-edited.sh");
    rmSync(join(g.root, ".git/objects", lost.slice(0, 2), lost.slice(2)));
    // The config of whoever runs it changes nothing.
    for (const [key, value] of [["diff.external", "false"], ["diff.context", "9"], ["color.ui", "always"], ["diff.noprefix", "true"]]) g.git(["config", key!, value!]);
    const r = await run(g);
    const lines = await firstLines(g.root, r);
    const told = Object.fromEntries(commands(annotateAffected(r, lines)).map((c) => [c.file, c.line]));
    expect(told).toEqual({ "run/edited.sh": "13", "run/cut.sh": "5", "run/cut-top.sh": "1", "ops/moved.sh": undefined, "ops/moved-edited.sh": "32", "run/lost.sh": undefined, "run/new.sh": "1", "run/bytes.sh": undefined });
    expect(annotateAffected(r, lines)).toContain("::notice file=run/edited.sh,line=13,title=Docsworth%3A 1 page to check::");
    // Nor a word where the change can't be read again.
    expect(await firstLines(g.root, { ...r, base: "f".repeat(40) })).toEqual(new Map());
  });

  it("ask git about no more files than they show", async () => {
    const names = Array.from({ length: 13 }, (_, i) => `run/${i}.sh`);
    const g = checkout({ ...runbook("a", {}, names.map((n) => `Run \`${n}\`.\n`).join("\n")), ...Object.fromEntries(names.map((n) => [n, "1\n"])) });
    change(g, Object.fromEntries(names.map((n) => [n, "2\n"])));
    const r = await run(g);
    expect(r.pages[0]!.files).toHaveLength(13);
    expect([...(await firstLines(g.root, r)).keys()]).toEqual(commands(annotateAffected(r)).map((c) => c.file));
  });

  it("start no command but their own, whatever a title or a path holds", () => {
    const hostile = ["a\n::error::x", "a\r::add-mask::x", "\r\n::stop-commands::x", "%0A::error::x", "%", "%25", "a,line=3", "a::b", "x,title=y::z", "##[error]x", "::", "\u001b[2J\u202e", "\u2028::error::x", "a=b"];
    // What `printable` makes of a character that shows as nothing or moves the line: the escape's own text.
    const shown = (text: string) => text.replaceAll("\r", "\\x0d").replaceAll("\n", "\\x0a").replace("\u001b", "\\x1b").replace("\u202e", "\\u202e").replace("\u2028", "\\u2028");
    for (const text of hostile) {
      const read = commands(annotateAffected({ ...NONE, pages: [one({ title: text, path: text, files: [{ path: text, change: "changed", named_in: "text" }] })] }));
      expect(read, JSON.stringify(text)).toEqual([{ command: "notice", file: shown(text), title: "Docsworth: 1 page to check", message: `${shown(text)}: mentions it in its text, so check it's still right (${shown(text)}, verified 2026-10-15)` }]);
    }
  });
});

describe("what --fail says", () => {
  it("names each page that fails it, ten at most, and none that doesn't; and starts no command", () => {
    const tied = (n: number, fm = {}) => one({ path: `docs/${n}.md`, files: [{ path: "x.sh", change: "changed", named_in: "sources" }], ...fm });
    expect(failing({ ...NONE, others: 2, pages: [one(), tied(1, { updated: true })] })).toBeNull();
    expect(failing({ ...NONE, pages: [tied(1), one({ path: "docs/text.md" }), tied(2), tied(3, { updated: true })] })).toBe("--fail: 2 pages this change doesn't edit: docs/1.md, docs/2.md");
    expect(failing({ ...NONE, pages: Array.from({ length: 12 }, (_, n) => tied(n)) })).toMatch(/^--fail: 12 pages this change doesn't edit: (docs\/\d\.md, ){9}docs\/9\.md and 2 more$/);
    expect(failing({ ...NONE, pages: [tied(1, { path: "docs/##[add-mask]x.md" })] })).toBe("--fail: 1 page this change doesn't edit: docs/##\\[add-mask]x.md");
  });
});

describe("the command", () => {
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "affected", ...args], { encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it("prints the notes, fails with --fail on a changed alert's runbook left as it was, and says on stderr which that is, and which file it couldn't read", () => {
    const g = checkout({ ...runbook("diskfull"), "rules/node.yml": rules({ alert: "DiskFull" }) });
    change(g, { "rules/node.yml": rules({ alert: "DiskFull", at: 90 }) });
    const note = "::notice file=rules/node.yml,line=5,title=Docsworth%3A 1 page to check::About diskfull: is the runbook of alert DiskFull, so check it's still right (docs/diskfull.md, verified 2026-10-15)\n";
    expect(cli(g.root, "--base", "main", "--annotations")).toEqual({ code: 0, out: note, err: "" });
    expect(cli(g.root, "--base", "main", "--annotations", "--fail", "--sources-only")).toEqual({ code: 1, out: note, err: "docsworth: --fail: 1 page this change doesn't edit: docs/diskfull.md\n" });
    // In another repository than the pages', its lines are read there.
    const pages = checkout(runbook("diskfull"));
    expect(cli(pages.root, "--code", g.root, "--repo", "acme/svc", "--base", "main", "--annotations").out).toBe(note);
    for (const other of ["--json", "--markdown"]) expect(cli(g.root, "--base", "main", "--annotations", other)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("cannot be used with") });
    // GitHub's runner reads stderr too, and `##[` starts a command wherever it stands in a line.
    change(g, { "rules/###[add-mask]x.yml": `${rules({ alert: "A" })}  - alert: [\n`, ...runbook("diskfull", {}, "# At 90\n") });
    const r = cli(g.root, "--base", "main", "--annotations", "--fail");
    expect(r).toEqual({ code: 0, out: "", err: expect.stringMatching(/^docsworth: alerts not read: rules\/###\\\[add-mask\]x\.yml isn't valid YAML at line \d+\n$/) });
    expect(JSON.parse(cli(g.root, "--base", "main", "--json").out)).toMatchObject({ unread: [{ path: "rules/###[add-mask]x.yml" }] });
  }, 120_000);
});
