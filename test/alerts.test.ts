import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AlertRule, alertReport, alertsIn, AlertsError, DOCUMENT_MAX, FILE_MAX, formatAlerts, hasSeverity, mayHaveHeading, readRules } from "../src/core/alerts.js";
import { linkReader } from "../src/core/link-reader.js";
import { loadRepo } from "../src/core/repo.js";
import { gitAt } from "./git-fixture.js";
import { INDEX, makeRepo, NOW, page } from "./helpers.js";

// `docsworth alerts`: what a rule file holds, which page a runbook link names, and how it stands.
// The rules are made up, in the shapes the Prometheus, Prometheus Operator and Grafana docs give.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

function folder(files: Record<string, string | Buffer>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-alerts-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: Acme/knowledge\nsite_url: https://docs.example.com/docs/\nstatic_dirs: [static]\n";
function repoOf(files: Record<string, string>, config = CONFIG) {
  const repo = makeRepo({ ...INDEX, ...files }, { config, codeowners: "/knowledge/ @acme/platform\n" });
  cleanups.push(repo.cleanup);
  return repo;
}

const names = (text: string) => alertsIn(text).rules.map((r) => r.alert);
/** The one rule of a file with these lines under its `annotations`. */
const annotated = (annotations: string, expr = "up == 0") => alertsIn(`groups:\n- name: g\n  rules:\n  - alert: DiskFull\n    expr: ${expr}\n    annotations:\n      ${annotations}\n`).rules[0]!;

const PROMETHEUS = `
groups:
  - name: node
    interval: 30s
    labels:
      severity: warning
    rules:
      - record: job:up:sum
        expr: sum by (job) (up)
      - alert: DiskFull
        expr: node_filesystem_avail_bytes < 1e9
        for: 10m
        keep_firing_for: 5m
        labels:
          severity: critical
        annotations:
          summary: "{{ $labels.instance }} is full"
          runbook_url: https://github.com/acme/knowledge/blob/main/knowledge/runbooks/disk.md
      - alert: HighLatency
        expr: latency > 1
`;

const OPERATOR = `
apiVersion: v1
kind: Service
spec: { ports: [{ port: 80 }] }
---
# Source: chart/templates/rules.yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata: { name: node }
spec:
  groups:
    - name: node
      rules:
        - alert: DiskFull
          expr: 1
          annotations: { runbook_url: knowledge/runbooks/disk.md }
---
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
spec:
  groups: [{ name: api, rules: [{ alert: HighLatency, expr: 1 }] }]
`;

const GRAFANA = `
apiVersion: 1
groups:
  - orgId: 1
    name: api
    folder: Payments
    interval: 60s
    rules:
      - uid: a1
        title: High error rate
        condition: C
        data: [{ refId: A }]
        labels: { severity: page }
        annotations:
          runbook_url: https://docs.example.com/docs/runbooks/{{ $$labels.alertname }}
      - uid: a2
        title: No notes at all
        condition: C
        data: [{ refId: A }]
      - uid: a3
        title: A recorded one
        data: [{ refId: A }]
        record: { metric: m, from: A }
deleteRules:
  - uid: gone
`;

describe("reading rule files", () => {
  it("reads Prometheus's rules, with the group's labels under the rule's own, and no recording rule", () => {
    expect(alertsIn(PROMETHEUS)).toEqual({
      held: true,
      problem: null,
      rules: [
        { alert: "DiskFull", severity: "critical", group: "node", link: "https://github.com/acme/knowledge/blob/main/knowledge/runbooks/disk.md", nameless: false },
        { alert: "HighLatency", severity: "warning", group: "node", link: null, nameless: false },
      ],
    });
  });

  it("reads PrometheusRule objects among others in one stream, and those of a list from the cluster", () => {
    expect(names(OPERATOR)).toEqual(["DiskFull", "HighLatency"]);
    expect(names("apiVersion: v1\nkind: List\nitems:\n- kind: PrometheusRule\n  spec:\n    groups:\n    - rules:\n      - alert: DiskFull\n")).toEqual(["DiskFull"]);
  });

  it("reads Grafana's provisioned rules, one with no annotations too, and not one that records", () => {
    const { rules } = alertsIn(GRAFANA);
    expect(rules.map((r) => [r.alert, r.severity, r.link])).toEqual([
      ["High error rate", "page", "https://docs.example.com/docs/runbooks/High error rate"],
      ["No notes at all", null, null],
    ]);
  });

  it("finds none in other YAML that has groups and rules, and says it holds none", () => {
    for (const other of [
      "groups:\n- rules:\n  - title: Use tabs\n    annotations: {}\n",
      "groups:\n- name: web\n  rules:\n  - port: 443\n",
      "groups: [admins, ops]\nrules: 3\n",
      "groups:\n  a: { rules: { alert: x } }\n",
      "groups: ~\nrules:\n",
      "- groups\n- rules\n",
      "groups rules",
    ])
      expect(alertsIn(other), other).toEqual({ rules: [], held: false, problem: null });
    // Rules of its own, though none is an alert.
    expect(alertsIn("groups:\n- rules:\n  - record: a\n    expr: b\n")).toEqual({ rules: [], held: true, problem: null });
  });

  it("takes a number for a string, and null, a map or a list for nothing", () => {
    expect(names("groups:\n- rules:\n  - alert: 404\n  - alert: 1e3\n  - alert: null\n  - alert: ~\n  - alert:\n  - alert: [a]\n  - alert: { a: b }\n  - 7\n  -\n")).toEqual(["404", "1e3"]);
    for (const nothing of ["runbook_url: null", "runbook_url: ''", "runbook_url: [a]", "runbook_url: { a: b }", "summary: x"]) expect(annotated(nothing).link, nothing).toBeNull();
    expect(annotated("runbook_url: 404").link).toBe("404");
    expect(alertsIn("groups:\n- rules:\n  - alert: A\n    annotations: [x]\n    labels: 3\n").rules).toMatchObject([{ alert: "A", link: null, severity: null }]);
  });

  it("takes `runbook` where there's no `runbook_url`", () => {
    expect(annotated("runbook: knowledge/a.md").link).toBe("knowledge/a.md");
    expect(annotated("runbook_url:\n      runbook: knowledge/a.md").link).toBe("knowledge/a.md");
    expect(annotated("runbook: knowledge/a.md\n      runbook_url: knowledge/b.md").link).toBe("knowledge/b.md");
  });

  it("follows aliases and merge keys, a rule's own keys first", () => {
    const text = `
x: &base { runbook_url: knowledge/base.md, summary: s }
y: &labels { severity: page }
groups:
- name: g
  rules:
  - &one { alert: A, labels: *labels, annotations: { <<: *base } }
  - { alert: B, annotations: { <<: *base, runbook_url: knowledge/own.md } }
  - { <<: *one, alert: C }
  - { alert: D, annotations: { <<: [{ summary: t }, *base] } }
  - { alert: E, annotations: *nowhere }
`;
    expect(alertsIn(text).rules.map((r) => [r.alert, r.severity, r.link])).toEqual([
      ["A", "page", "knowledge/base.md"],
      ["B", null, "knowledge/own.md"],
      ["C", "page", "knowledge/base.md"],
      ["D", null, "knowledge/base.md"],
      ["E", null, null],
    ]);
  });

  it("reads Windows line ends, and says the right line of what isn't YAML", () => {
    const crlf = (text: string) => text.replace(/\n/g, "\r\n");
    expect(names(crlf(OPERATOR))).toEqual(["DiskFull", "HighLatency"]);
    const broken = "a: 1\n---\ngroups:\n- rules:\n  - alert: A\n  bad\n";
    expect(alertsIn(broken).problem).toBe("isn't valid YAML at line 6");
    expect(alertsIn(crlf(broken)).problem).toBe("isn't valid YAML at line 6");
  });

  it("says a Helm template isn't rendered, and gives the other documents' alerts", () => {
    const { rules, problem } = alertsIn(`${OPERATOR}---\n{{- if .Values.on }}\nkind: PrometheusRule\nspec: {}\n{{- end }}\n`);
    expect(rules.map((r) => r.alert)).toEqual(["DiskFull", "HighLatency"]);
    expect(problem).toBe("isn't valid YAML at line 23. If it's a Helm template, render it first: `helm template … | docsworth alerts -`");
  });

  it.each([
    ["is nested deep", `groups: rules\nx: ${"[".repeat(20_000)}`],
    ["has 600 groups that are each the same 600 rules", `x: &r [${"{alert: A},".repeat(600)}]\ny: &g { rules: *r }\ngroups: [${"*g,".repeat(600)}]\n`],
    ["has a map that merges itself", "groups:\n- &a { <<: *a, rules: [] }\n"],
    ["gives one long address to 400 rules", `x: &u ${"u".repeat(1_000_000)}\ngroups:\n- rules: [${"{alert: A, annotations: {runbook_url: *u}},".repeat(400)}]\n`],
  ])("reads nothing of a document that %s, and all of the next", (_, text) => {
    const read = (() => {
      try {
        return alertsIn(`${text}\n---\ngroups:\n- rules:\n  - alert: Next\n`);
      } catch (err) {
        return String(err);
      }
    })();
    expect(read).toMatchObject({ rules: [{ alert: "Next" }], problem: "is nested too deep, or repeats itself too often, to read" });
  }, 60_000);

  it("gives each alert a digest of its rule where it's asked for one, and reads no more of a hostile document for it", () => {
    expect(alertsIn(PROMETHEUS).rules[0]).not.toHaveProperty("digest");
    const digests = (text: string) => alertsIn(text, false, true).rules.map((r) => r.digest);
    const [disk, latency] = digests(PROMETHEUS);
    expect(disk).toMatch(/^[0-9a-f]{64}$/);
    expect(latency).not.toBe(disk);
    expect(digests(PROMETHEUS.replace("1e9", "2e9"))).toEqual([expect.not.stringMatching(disk!), latency]);
    // Everything else about the alerts is as it was.
    expect(alertsIn(PROMETHEUS, false, true).rules.map(({ digest: _, ...r }) => r)).toEqual(alertsIn(PROMETHEUS).rules);

    const problem = "is nested too deep, or repeats itself too often, to read";
    const hostile = {
      "a rule that holds itself": "groups:\n- rules:\n  - &r { alert: A, labels: { x: *r } }\n",
      "a list named again and again": `x: &x [${"a,".repeat(1000)}]\ngroups:\n- rules: [${"{alert: A, data: *x},".repeat(1000)}]\n`,
      "a long text named again and again": `x: &x ${"u".repeat(1_000_000)}\ngroups:\n- rules: [${"{alert: A, expr: 1, for: *x},".repeat(400)}]\n`,
    };
    for (const [what, text] of Object.entries(hostile)) {
      expect(alertsIn(text), what).toMatchObject({ problem: null });
      expect(alertsIn(text, false, true), what).toMatchObject({ problem });
    }
    // As many as a document may hold, as people write them.
    const rule = (i: number) => `  - alert: Alert${i}\n    expr: sum(rate(http_requests_total{job="api", code=~"5.."}[5m])) > ${i}\n    for: 10m\n    labels:\n      severity: page\n      team: core\n    annotations:\n      summary: "{{ $labels.instance }} fails"\n      runbook_url: https://github.com/acme/knowledge/blob/main/knowledge/runbooks/a${i}.md\n`;
    const many = `groups:\n- name: g\n  rules:\n${Array.from({ length: Math.floor(DOCUMENT_MAX / (rule(9999).length + 1)) }, (_, i) => rule(i)).join("")}`;
    expect(new Set(digests(many)).size).toBeGreaterThan(5000);
  }, 60_000);

  it("doesn't parse a document that's too big, and passes over a big one with no alerts", () => {
    const big = `groups:\n- rules:\n  - alert: A\n# ${"x".repeat(DOCUMENT_MAX)}`;
    expect(alertsIn(big)).toEqual({ rules: [], held: false, problem: "has a YAML document over 2 MB: give it in smaller ones, such as a namespace at a time" });
    expect(alertsIn(`kind: ConfigMap\n# ${"x".repeat(DOCUMENT_MAX)}\n---${PROMETHEUS}`)).toMatchObject({ rules: [{ alert: "DiskFull" }, { alert: "HighLatency" }], problem: null });
  });
});

describe("a link that asks for the alert's name", () => {
  const link = (ask: string, expr?: string) => {
    const { link, nameless } = annotated(`runbook_url: 'https://a.example/${ask}.md'`, expr);
    return [link, nameless];
  };

  it("has it, however the template is spaced, and says Prometheus leaves it empty", () => {
    for (const ask of ["{{ $labels.alertname }}", "{{$labels.alertname}}", "{{- .Labels.alertname -}}", "{{   $labels.alertname  }}"]) expect(link(ask), ask).toEqual(["https://a.example/DiskFull.md", true]);
  });

  it("may be empty in a query, which leads to the page all the same, and not in a fragment", () => {
    const at = (rest: string) => annotated(`runbook_url: 'https://a.example/disk.md${rest}'`);
    expect(at("?from={{ $labels.alertname }}")).toMatchObject({ link: "https://a.example/disk.md?from=DiskFull", nameless: false });
    expect(at("?from={{ $labels.alertname }}#{{ $labels.alertname }}")).toMatchObject({ nameless: true });
    expect(at("#{{ $labels.alertname }}?x")).toMatchObject({ nameless: true });
  });

  it("is left alone where the query has an alertname of its own, or it asks for anything else", () => {
    expect(link("{{ $labels.alertname }}", "ALERTS > 0")).toEqual(["https://a.example/{{ $labels.alertname }}.md", false]);
    expect(link("{{ $labels.alertname }}", "count by (alertname) (x)")).toEqual(["https://a.example/{{ $labels.alertname }}.md", false]);
    expect(link("{{ $labels.job }}")).toEqual(["https://a.example/{{ $labels.job }}.md", false]);
  });

  it("has it in VictoriaMetrics' own kind of rule, as vmalert gives it", () => {
    const of = (kind: string) => alertsIn(`kind: ${kind}\nspec:\n  groups:\n  - rules:\n    - alert: A\n      annotations: { runbook_url: "x/{{ $labels.alertname }}" }\n`).rules[0]!;
    expect([of("VMRule"), of("PrometheusRule")]).toMatchObject([{ link: "x/A", nameless: false }, { link: "x/A", nameless: true }]);
  });

  it("puts a name in as it's written", () => {
    expect(alertsIn("groups:\n- rules:\n  - title: $& x\n    data: []\n    annotations: { runbook_url: '/{{ $labels.alertname }}' }\n").rules[0]!.link).toBe("/$& x");
  });
});

describe("the files", () => {
  const ALERT = (name: string) => `groups:\n- rules:\n  - alert: ${name}\n`;

  it("reads a folder's YAML, in order, and skips node_modules and folders with a dot", () => {
    const root = folder({ "b.yaml": ALERT("B"), "a/x.YML": ALERT("A"), "c.json": ALERT("No"), "node_modules/p/r.yml": ALERT("No"), ".git/r.yml": ALERT("No"), "other.yml": "a: 1\n", "broken.yml": "a: [\n" });
    expect(readRules([root])).toMatchObject({ rules: [{ alert: "A", file: join(root, "a/x.YML") }, { alert: "B", file: join(root, "b.yaml") }], unread: [], notes: [] });
  });

  it("says when a file named holds no alert, but not when it holds rules that record", () => {
    const root = folder({ "other.yml": "a: 1\n", "record.yml": "groups:\n- rules:\n  - record: a\n" });
    expect(readRules([join(root, "other.yml"), join(root, "record.yml")])).toEqual({ rules: [], unread: [], notes: [`${join(root, "other.yml")} holds no alert`] });
  });

  it("says that a file named isn't YAML, or is a template, where one in a folder is passed over", () => {
    const root = folder({ "a.yaml": '{{ include "chart.alerts" . }}\n', "b.yaml": "a: [\n" });
    const files = ["a.yaml", "b.yaml"].map((f) => join(root, f));
    expect(readRules(files)).toEqual({
      rules: [],
      unread: [
        { file: files[0], why: "is a template: render it first: `helm template … | docsworth alerts -`" },
        { file: files[1], why: "isn't valid YAML at line 2" },
      ],
      notes: [],
    });
    expect(readRules([root])).toEqual({ rules: [], unread: [], notes: [] });
  });

  it("reads a file once, however it's named, and one it links to", () => {
    const root = folder({ "in/a.yml": ALERT("A"), "out/b.yml": ALERT("B") });
    symlinkSync(join(root, "out/b.yml"), join(root, "in/b.yml"));
    expect(readRules([join(root, "in"), join(root, "in/a.yml"), join(root, "out")]).rules.map((r) => r.alert)).toEqual(["A", "B"]);
  });

  it("doesn't follow a link to a folder, says so, and isn't stopped by one that leads to itself or nowhere", () => {
    const root = folder({ "in/z.yml": ALERT("Z"), "out/b.yml": ALERT("B") });
    symlinkSync(join(root, "in"), join(root, "in/again"));
    symlinkSync(join(root, "in/loop"), join(root, "in/loop"));
    symlinkSync(join(root, "nowhere"), join(root, "in/gone.yml"));
    const read = readRules([join(root, "in")]);
    expect(read.rules.map((r) => r.alert)).toEqual(["Z"]);
    expect(read.notes).toEqual([`${join(root, "in/again")} is a link to a folder, so it isn't followed: name it to read it`]);
    expect(read.unread).toEqual([{ file: join(root, "in/gone.yml"), why: "can't be read (ENOENT)" }]);
  });

  it("refuses a path that isn't there, and says what it can't read", () => {
    const root = folder({ "big.yml": "" });
    // A hole on the disk, of more than Node reads at once: its size alone refuses it.
    truncateSync(join(root, "big.yml"), 3 * 1024 ** 3);
    expect(() => readRules([join(root, "no.yml")])).toThrow(new AlertsError(`no file or folder at ${join(root, "no.yml")}`));
    expect(readRules([join(root, "big.yml")]).unread).toEqual([{ file: join(root, "big.yml"), why: "is over 20 MB" }]);
    expect(readRules(["-"], Buffer.alloc(FILE_MAX + 1, 0x20)).unread).toEqual([{ file: "(standard input)", why: "is over 20 MB" }]);
    expect(readRules(["/dev/null"]).unread).toEqual([{ file: "/dev/null", why: "isn't a regular file: pipe it in, with `-` in its place" }]);
  });

  it("reads UTF-16, as PowerShell writes it, and a byte order mark in UTF-8", () => {
    const mark = String.fromCharCode(0xfeff);
    const root = folder({ "a.yml": Buffer.from(mark + ALERT("A"), "utf16le"), "b.yml": mark + ALERT("B") });
    expect(readRules([root]).rules.map((r) => r.alert)).toEqual(["A", "B"]);
  });
});

describe("which page a link names", () => {
  const FILES = {
    "knowledge/runbooks/disk.md": page({ id: "disk", type: "runbook", title: "Disk full" }, "# Disk full\n\n## Free some space\n"),
    "knowledge/runbooks/01-deploy.md": page({ id: "deploy", title: "Deploy" }),
    "knowledge/runbooks/moved.md": page({ id: "moved", title: "Moved", slug: "/ops/moved" }),
    "knowledge/api/index.md": page({ id: "api", title: "API" }),
    "knowledge/broken.md": page({ id: "broken", title: null }),
    "knowledge/a b.md": page({ id: "a-b" }),
    "knowledge/img/x.png": "",
    "static/s.pdf": "",
    "README.md": "# Read me\n",
  };
  /** Each link against what it should name: a page's path, or the target's own words. */
  const check = (cases: Record<string, string>, config?: string) => {
    const read = linkReader(repoOf(FILES, config));
    const got = Object.fromEntries(
      Object.keys(cases).map((link) => {
        const t = read(link);
        return [link, "page" in t ? `${t.page.path}${t.fragment === null ? "" : `#${t.fragment}`}` : "gone" in t ? `gone: ${t.gone}` : "invalid" in t ? `invalid: ${t.invalid}` : `elsewhere: ${t.elsewhere}`];
      }),
    );
    expect(got).toEqual(cases);
  };
  const DISK = "knowledge/runbooks/disk.md";
  const NO_PAGE = "gone: no page at knowledge/runbooks/gone.md";

  it("knows a file's address on GitHub, on any branch", () => {
    const sha = "a".repeat(40);
    check({
      [`https://github.com/acme/knowledge/blob/main/${DISK}`]: DISK,
      [`https://github.com/ACME/Knowledge/blob/main/${DISK}?plain=1#free-some-space`]: `${DISK}#free-some-space`,
      [`http://www.github.com/acme/knowledge/raw/${sha}/${DISK}`]: DISK,
      [`https://raw.githubusercontent.com/acme/knowledge/main/${DISK}`]: DISK,
      [`https://raw.githubusercontent.com/acme/knowledge/refs/heads/main/${DISK}`]: DISK,
      [`https://raw.githubusercontent.com/acme/knowledge/refs/heads/main/old/${DISK}`]: `gone: no page at old/${DISK}`,
      [`https://github.com/acme/knowledge/edit/fix/the/disk/${DISK}/`]: DISK,
      [`https://github.com/acme/knowledge/blob/fix%2Fdisk/knowledge%2Frunbooks%2Fdisk.md`]: DISK,
      "https://github.com/acme/knowledge/blob/main/knowledge/x/../runbooks/%2e%2e/runbooks/disk.md": DISK,
      "https://github.com/acme/knowledge/blob/main/knowledge/a%20b.md": "knowledge/a b.md",
      "https://github.com/acme/knowledge/blob/main/knowledge/broken.md": "invalid: knowledge/broken.md",
      "https://github.com/acme/knowledge/blob/main/knowledge/runbooks/gone.md": NO_PAGE,
      "https://github.com/acme/knowledge/blob/fix/disk/knowledge/runbooks/gone.md": NO_PAGE,
      "https://github.com/acme/knowledge/blob/main/knowledge/runbooks/Disk.md": "gone: no page at knowledge/runbooks/Disk.md",
      // `main` is a branch, so none is called `main/old`: the file asked for isn't there.
      "https://github.com/acme/knowledge/blob/main/old/knowledge/runbooks/disk.md": "gone: no page at old/knowledge/runbooks/disk.md",
      "https://github.com/acme/knowledge/blob/main/README.md": "elsewhere: README.md isn't a page",
      "https://github.com/acme/knowledge/tree/main/knowledge/runbooks": "elsewhere: knowledge/runbooks isn't a page",
      "https://github.com/acme/knowledge/tree/main": "elsewhere: not a file's address",
      "https://github.com/acme/knowledge/issues/12": "elsewhere: not a file's address",
      "https://github.com/acme/knowledge": "elsewhere: not a file's address",
      [`https://github.com/acme/other/blob/main/${DISK}`]: "elsewhere: ",
      [`https://github.com/acme/knowledge/blob/main/../../../other/blob/main/${DISK}`]: "elsewhere: ",
      [`https://gitlab.com/acme/knowledge/blob/main/${DISK}`]: "elsewhere: ",
    });
  });

  it("cuts the default branch the config names, slashes and all", () => {
    const config = CONFIG.replace("  org: acme\n", "  org: acme\n  default_branch: release/next\n");
    check(
      {
        [`https://github.com/acme/knowledge/blob/release/next/${DISK}`]: DISK,
        [`https://github.com/acme/knowledge/blob/release/next/old/${DISK}`]: `gone: no page at old/${DISK}`,
      },
      config,
    );
  });

  it("knows GitHub Enterprise's, by the host the config names", () => {
    const config = CONFIG.replace("  org: acme\n", "  org: acme\n  api_url: https://ghe.example.com/api/v3\n");
    check(
      {
        [`https://ghe.example.com/acme/knowledge/blob/main/${DISK}`]: DISK,
        [`https://ghe.example.com/raw/acme/knowledge/main/${DISK}`]: DISK,
        [`https://github.com/acme/knowledge/blob/main/${DISK}`]: "elsewhere: ",
        [`https://raw.githubusercontent.com/acme/knowledge/main/${DISK}`]: "elsewhere: ",
      },
      config,
    );
  });

  it("says when the config names no repository to compare with", () => {
    check({ [`https://github.com/acme/knowledge/blob/main/${DISK}`]: "elsewhere: the config has no `github.repo` to compare it with", "https://github.com/acme": "elsewhere: " }, "format: 1\ngithub:\n  org: acme\n");
  });

  describe("in local mode, where the config names no repository", () => {
    const LOCAL = "format: 1\ngithub:\n  org: acme\n";
    /** What `links` lead to, for a folder `prefix` into a checkout whose `origin` is `url`. */
    const reads = (url: string, links: string[], { prefix = "", config = LOCAL } = {}) => {
      const top = folder({});
      const root = join(top, prefix);
      for (const [path, text] of Object.entries({ ".knowledge/config.yaml": config, CODEOWNERS: "/knowledge/ @acme/platform\n", ...FILES })) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      const { git } = gitAt(top);
      git(["remote", "add", "origin", url]);
      const read = linkReader(loadRepo(root));
      return links.map((link) => {
        const t = read(link);
        return "page" in t ? t.page.path : "gone" in t ? `gone: ${t.gone}` : "invalid" in t ? `invalid: ${t.invalid}` : `elsewhere: ${t.elsewhere}`;
      });
    };
    const UNKNOWN = "elsewhere: the config has no `github.repo` to compare it with";
    const blob = (repo: string, path = DISK) => `https://github.com/${repo}/blob/main/${path}`;

    it("takes the one `origin` names on github.com for this one, however it's written", () => {
      for (const url of ["https://github.com/Acme/Knowledge.git", "https://x:secret@github.com/acme/knowledge", "git@github.com:acme/knowledge.git", "ssh://git@github.com/acme/knowledge.git"])
        expect(reads(url, [blob("acme/knowledge"), `https://raw.githubusercontent.com/ACME/knowledge/main/${DISK}`, blob("acme/knowledge", "knowledge/runbooks/gone.md")]), url).toEqual([DISK, DISK, NO_PAGE]);
    });

    it("never takes another repository for it: one of its owner's, one of its name, one it was forked from, or one on another host", () => {
      expect(reads("https://github.com/acme/knowledge.git", ["acme/other", "other/knowledge", "acme/knowledge-2", "acme/knowledge.wiki"].map((r) => blob(r)))).toEqual(Array(4).fill("elsewhere: "));
      for (const url of ["https://gitlab.com/acme/knowledge.git", "https://github.com.example.com/acme/knowledge.git", "../acme/knowledge"]) expect(reads(url, [blob("acme/knowledge")]), url).toEqual([UNKNOWN]);
      // A GitHub of their own in the config, and a remote on github.com: the same name on each is two repositories.
      expect(reads("https://github.com/acme/knowledge.git", [`https://ghe.example.com/acme/knowledge/blob/main/${DISK}`, blob("acme/knowledge")], { config: LOCAL.replace("  org: acme\n", "  org: acme\n  api_url: https://ghe.example.com/api/v3\n") })).toEqual([UNKNOWN, "elsewhere: "]);
    });

    it("reads a file's address from the repository's top, where the folder is further down in it", () => {
      expect(reads("https://github.com/acme/mono.git", [blob("acme/mono", `teams/docs/${DISK}`), blob("acme/mono"), blob("acme/mono", "teams/docs/knowledge/runbooks/gone.md"), `https://github.com/acme/mono/blob/fix/disk/teams/docs/${DISK}`, "https://github.com/acme/mono/tree/main/teams/docs", "https://github.com/acme/mono/tree/main/teams/docs-old"], { prefix: "teams/docs" })).toEqual([
        DISK,
        "elsewhere: a file of this repository outside teams/docs/",
        NO_PAGE,
        DISK,
        "elsewhere: the repository isn't a page",
        "elsewhere: a file of this repository outside teams/docs/",
      ]);
    });

    it("goes by the config's repository where it names one, whatever `origin` is", () => {
      expect(reads("https://github.com/acme/fork.git", [blob("acme/knowledge"), blob("acme/fork")], { config: CONFIG })).toEqual([DISK, "elsewhere: "]);
    });
  });

  it("knows the docs site's addresses, by the routes it serves pages at", () => {
    check({
      "https://docs.example.com/docs/runbooks/disk": DISK,
      "https://docs.example.com/docs/runbooks/disk/?q=1#free-some-space": `${DISK}#free-some-space`,
      "http://docs.example.com/docs/runbooks/disk.html": DISK,
      "https://docs.example.com/docs/runbooks/disk/index.html": DISK,
      "https://docs.example.com/docs/runbooks/deploy": "knowledge/runbooks/01-deploy.md",
      "https://docs.example.com/docs/runbooks/01-deploy/": "knowledge/runbooks/01-deploy.md",
      "https://docs.example.com/docs/ops/moved": "knowledge/runbooks/moved.md",
      "https://docs.example.com/docs/api/": "knowledge/api/index.md",
      "https://docs.example.com/docs": "knowledge/index.md",
      "https://docs.example.com/docs/broken": "invalid: knowledge/broken.md",
      "https://docs.example.com/docs/runbooks/gone": "gone: no page of this repo is at /runbooks/gone on the docs site",
      "https://docs.example.com/docs/runbooks": "elsewhere: a folder or a file of the docs site, not a page",
      "https://docs.example.com/docs/s.pdf": "elsewhere: a folder or a file of the docs site, not a page",
      "https://docs.example.com/docs-archive/runbooks/disk": "elsewhere: ",
      "https://docs.example.com:8443/docs/runbooks/disk": "elsewhere: ",
      "https://www.docs.example.com/docs/runbooks/disk": "elsewhere: ",
    });
  });

  it("knows the web app's address of a page by its id, and doesn't call one it hasn't gone", () => {
    check({
      "http://127.0.0.1:4747/p/disk#free-some-space": `${DISK}#free-some-space`,
      "https://wiki.example.com/r/acme/p/disk": DISK,
      "https://wiki.example.com/p/broken": "invalid: knowledge/broken.md",
      "https://wiki.example.com/r/acme/p/gone": "elsewhere: no page here has the id gone, if that's Docsworth's web app",
      "https://wiki.example.com/p/disk/more": "elsewhere: ",
      "https://wiki.example.com/q/disk": "elsewhere: ",
    });
  });

  it("knows a path from the repository's top, and nothing in other words", () => {
    check({
      [DISK]: DISK,
      [`/${DISK}#free-some-space`]: `${DISK}#free-some-space`,
      "./knowledge/runbooks/../runbooks/disk.md": DISK,
      "knowledge\\runbooks\\disk.md": DISK,
      "knowledge/a%20b.md": "knowledge/a b.md",
      "knowledge/runbooks/gone.md": NO_PAGE,
      "knowledge/../README.md": "elsewhere: neither an address nor a path under knowledge/",
      "runbooks/disk.md": "elsewhere: neither an address nor a path under knowledge/",
      "Restart it, then wait": "elsewhere: neither an address nor a path under knowledge/",
      "note: restart it": "elsewhere: ",
      "ftp://github.com/acme/knowledge/blob/main/knowledge/runbooks/disk.md": "elsewhere: ",
    });
  });

  it("can't tell a template, except past the page's address", () => {
    const template = "elsewhere: a template, filled in later";
    check({
      "https://github.com/acme/knowledge/blob/main/knowledge/{{ $labels.job }}.md": template,
      "https://github.com/acme/knowledge/blob/main/knowledge/${JOB}.md": template,
      "{{ .Values.base }}/disk": template,
      [`https://github.com/acme/knowledge/blob/main/${DISK}?x={{ "#nope" }}`]: DISK,
      [`https://github.com/acme/knowledge/blob/main/${DISK}#{{ $labels.job }}`]: DISK,
    });
  });
});

describe("a link to a heading", () => {
  const { pages } = (() => {
    const repo = makeRepo({ "knowledge/p.md": page({ title: "The page" }, "# The page\n\n## Free some `disk` space\n\n### Größe & Zeit\n\n## 部署\n\nSetext one\n---\n\n> ## Quoted\n\n## Named {#own-id}\n\n## Attr { #mk .x }\n\n<a name=\"anchor\"></a>\n\n```\n## In code\n```\n\nSee [it](#rollback).\n") });
    repo.cleanup();
    return repo;
  })();
  const has = (fragment: string) => mayHaveHeading(pages[0]!, fragment);

  it("is right in every way a site makes an id of it", () => {
    for (const yes of ["the-page", "free-some-disk-space", "free-some-disk-space-1", "free-some-disk-space_1", "größe--zeit", "groe-zeit", "部署", "_1", "setext-one", "quoted", "own-id", "mk", "anchor", "user-content-quoted", "Quoted"]) expect(has(yes), yes).toBe(true);
  });

  it("isn't judged where it's no heading's", () => {
    for (const other of ["", "-", "L12", "L12-L20", "L3C1-L4C9", ":~:text=x", "comment-0123456789abcdef"]) expect(has(other), other).toBe(true);
  });

  it("is dead where no heading is alike, a page's own link to it or its code no evidence", () => {
    for (const no of ["rollback", "in-code", "free-some", "quoted-text", "回滚", "own", "L12x"]) expect(has(no), no).toBe(false);
  });
});

describe("the report", () => {
  const rule = (alert: string, link: string | null, more: Partial<AlertRule & { file: string }> = {}) => ({ alert, link, severity: null, group: "g", nameless: false, file: "r.yml", ...more });
  const at = (id: string) => `knowledge/${id}.md`;
  const states = (files: Record<string, string>, rules: ReturnType<typeof rule>[]) => alertReport(repoOf(files), rules, NOW).alerts.map((a) => [a.alert, a.state, a.detail]);

  it("says how each page stands, by the citation gate, worst first", () => {
    const files = {
      [at("ok")]: page({ id: "ok" }),
      [at("late")]: page({ id: "late", last_verified: "2026-07-01", review_every: "90d" }),
      [at("draft")]: page({ id: "draft", status: "draft" }),
      [at("old")]: page({ id: "old", status: "deprecated" }),
      [at("older")]: page({ id: "older", status: "deprecated" }),
      [at("new")]: page({ id: "new", supersedes: ["old"] }),
      [at("lost")]: page({ id: "lost", owner_team: "payments" }),
      [at("bad")]: page({ id: "bad", title: null }),
    };
    const got = states(files, [
      ...["ok", "late", "draft", "old", "older", "lost", "bad", "gone"].map((id) => rule(id, at(id))),
      rule("away", "https://a.example/x"),
      rule("template", "{{ $labels.x }}"),
      rule("bare", null),
      rule("heading", `${at("late")}#nope`),
      rule("unnamed", at("ok"), { nameless: true }),
      rule("unnamed-gone", at("gone"), { nameless: true }),
      rule("unnamed-away", "https://a.example/x", { nameless: true }),
    ]);
    expect(got).toEqual([
      ["gone", "dead", "no page at knowledge/gone.md"],
      ["heading", "dead", "knowledge/late.md has no heading #nope"],
      ["unnamed", "dead", "Prometheus leaves {{ $labels.alertname }} empty in a rule: write the name in, as in knowledge/ok.md"],
      ["unnamed-gone", "dead", "Prometheus leaves {{ $labels.alertname }} empty in a rule: write the name in, as in knowledge/gone.md (no page at knowledge/gone.md)"],
      ["bare", "none", "no runbook"],
      ["bad", "invalid", "knowledge/bad.md: its frontmatter isn't valid, and `docsworth lint` says why"],
      ["old", "deprecated", "knowledge/old.md: deprecated, replaced by knowledge/new.md, @platform"],
      ["older", "deprecated", "knowledge/older.md: deprecated, and no page says it replaces it, @platform"],
      ["draft", "draft", "knowledge/draft.md: a draft, @platform"],
      ["lost", "unowned", "knowledge/lost.md: owner_team is `payments` but CODEOWNERS assigns @acme/platform, @payments"],
      ["late", "overdue", "knowledge/late.md: due 2026-09-29, 34 days ago, @platform"],
      ["away", "elsewhere", "https://a.example/x"],
      ["template", "elsewhere", "{{ $labels.x }}: a template, filled in later"],
      ["unnamed-away", "elsewhere", "https://a.example/x"],
      ["ok", "ok", "knowledge/ok.md"],
    ]);
  });

  it("judges on the day it's asked about", () => {
    const repo = repoOf({ [at("a")]: page({ id: "a", last_verified: "2026-10-15", review_every: "90d" }) });
    const state = (day: string) => alertReport(repo, [rule("A", at("a"))], new Date(`${day}T12:00:00Z`)).alerts[0]!.state;
    expect([state("2027-01-13"), state("2027-01-14")]).toEqual(["ok", "overdue"]);
  });

  it("says a verified page that was changed since waits, in local mode", () => {
    const repo = repoOf({ [at("a")]: page({ id: "a", status: "draft" }), ".knowledge/verified/a.md": page({ id: "a" }) }, "format: 1\ngithub:\n  org: acme\n");
    expect(loadRepo(repo.root).verified?.size).toBe(1);
    expect(alertReport(repo, [rule("A", at("a"))], NOW).alerts[0]).toMatchObject({ state: "draft", detail: "knowledge/a.md: a draft, with a change waiting to be verified, @platform" });
  });

  it("is one line for an alert with one link in several rules, and one for each link it has", () => {
    const report = alertReport(repoOf({ [at("a")]: page({ id: "a" }) }), [
      rule("A", at("a"), { severity: "warning" }),
      rule("A", at("a"), { severity: "critical", file: "s.yml" }),
      rule("A", at("gone"), { severity: "page" }),
      rule("A", null),
    ], NOW);
    expect(report.totals).toEqual({ dead: 1, none: 1, ok: 1 });
    expect(formatAlerts(report)).toBe(
      ["dead  A (page)               r.yml             no page at knowledge/gone.md", "none  A                      r.yml             no runbook", "ok    A (warning, critical)  r.yml and 1 more  knowledge/a.md", "", "3 alerts: 1 ok, 1 dead, 1 with no runbook"].join("\n"),
    );
    expect(report.alerts[2]!.rules).toEqual([{ file: "r.yml", group: "g", severity: "warning" }, { file: "s.yml", group: "g", severity: "critical" }]);
  });

  it("offers a page that has the name in it: by its title first, then a runbook, then one to cite", () => {
    const files = {
      [at("a-guide")]: page({ id: "a-guide" }, "When DiskFull fires, or NodeDown, or QueueStuck, or JobFailedOnce.\n"),
      [at("b-draft")]: page({ id: "b-draft", type: "runbook", status: "draft" }, "`NodeDown` and QueueStuck.\n"),
      [at("c-book")]: page({ id: "c-book", type: "runbook" }, "For NodeDown.\n"),
      [at("d-title")]: page({ id: "d-title", title: "DiskFull, step by step" }),
      [at("e-old")]: page({ id: "e-old", status: "deprecated", title: "SlowQueries" }, "SlowQueries\n"),
      [at("f-words")]: page({ id: "f-words" }, "Down is a word here, and so is 404. High CPU usage, [prod] Disk low, and cafe\u0301.\n"),
    };
    const offered = (name: string) => alertReport(repoOf(files), [rule(name, null)], NOW).alerts[0]!.mentioned_in;
    expect(Object.fromEntries(["DiskFull", "NodeDown", "QueueStuck", "SlowQueries", "High CPU", "High CPU us", "[prod] Disk low", "Down", "404", "Failed", "JobFailed", "nodedown", "🔥"].map((n) => [n, offered(n)]))).toEqual({
      DiskFull: at("d-title"),
      NodeDown: at("c-book"),
      QueueStuck: at("b-draft"),
      SlowQueries: null,
      "High CPU": at("f-words"),
      "High CPU us": null,
      "[prod] Disk low": at("f-words"),
      Down: null,
      404: null,
      Failed: null,
      JobFailed: null,
      nodedown: null,
      "🔥": null,
    });
  });

  it("keeps the severities asked for, in any case, and one a template gives", () => {
    const keeps = (severity: string | null) => hasSeverity(rule("A", null, { severity }), ["Critical", "page"]);
    expect(["critical", "PAGE", "{{ $labels.s }}", "warning", null].map(keeps)).toEqual([true, true, true, false, false]);
  });

  it("prints what a rule says escaped", () => {
    const report = alertReport(repoOf({}), [rule("A\u001b[2J", "https://a.example/\u202e"), rule("B\nok  C", null)], NOW);
    expect(formatAlerts(report)).toContain("A\\x1b[2J");
    expect(formatAlerts(report)).toContain("https://a.example/\\u202e");
    expect(formatAlerts(report).split("\n")).toHaveLength(4);
  });
});

describe("the command", () => {
  const run = (args: string[], input = "") => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "alerts", ...args], { encoding: "utf8", input });
    return { exit: r.status, out: r.stdout, err: r.stderr };
  };
  const kb = () => ["--dir", repoOf({ "knowledge/runbooks/disk.md": page({ id: "disk" }) }).root];

  it("fails with --fail on a runbook that isn't one to trust, and only then", () => {
    const dir = kb();
    const good = `${PROMETHEUS}        annotations: { runbook_url: https://a.example/x }\n`;
    expect(run(["-", ...dir, "--fail"], good)).toEqual({
      exit: 0,
      out: "elsewhere  HighLatency (warning)  (standard input)  https://a.example/x\nok         DiskFull (critical)    (standard input)  knowledge/runbooks/disk.md\n\n2 alerts: 1 ok, 1 elsewhere\n",
      err: "",
    });
    expect(run(["-", ...dir], PROMETHEUS)).toMatchObject({ exit: 0, out: expect.stringContaining("2 alerts: 1 ok, 1 with no runbook\n") as string });
    expect(run(["-", ...dir, "--fail"], PROMETHEUS).exit).toBe(1);
    expect(run(["-", ...dir, "--fail", "--severity", "critical,page"], PROMETHEUS)).toMatchObject({ exit: 0, out: expect.stringContaining("1 alert: 1 ok\n") as string });
  }, 60_000);

  it("never passes what it couldn't read or didn't find", () => {
    const dir = kb();
    const half = `${PROMETHEUS.replace(/ {6}- alert: HighLatency[^]*/, "")}---\nkind: PrometheusRule\nx: [\n`;
    expect(run(["-", ...dir, "--fail"], half)).toMatchObject({ exit: 1, out: expect.stringContaining("1 alert: 1 ok\n") as string, err: expect.stringMatching(/^docsworth: not read: \(standard input\) isn't valid YAML at line \d+\n$/) as string });
    expect(run(["-", ...dir, "--fail"], "a: 1\n")).toEqual({ exit: 1, out: "0 alerts\n", err: "docsworth: (standard input) holds no alert\ndocsworth: no alert was found, so nothing was checked\n" });
    expect(run(["-", ...dir, "--fail", "--severity", "critcal"], PROMETHEUS)).toEqual({ exit: 1, out: "0 alerts\n", err: "docsworth: no alert has the severity critcal, so nothing was checked: theirs are critical, warning\n" });
    expect(run(["nowhere.yml", ...dir])).toEqual({ exit: 2, out: "", err: "docsworth: no file or folder at nowhere.yml\n" });
  }, 60_000);

  it("gives JSON, with what wasn't read", () => {
    const root = folder({ "a.yml": PROMETHEUS, "t.yml": "{{ if x }}\ngroups: rules\n" });
    const r = run([root, ...kb(), "--json"]);
    expect(JSON.parse(r.out)).toMatchObject({
      alerts: [{ state: "none", alert: "HighLatency", link: null, page: null }, { state: "ok", alert: "DiskFull", page: { id: "disk", path: "knowledge/runbooks/disk.md", owner_team: "platform" }, rules: [{ file: join(root, "a.yml"), group: "node", severity: "critical" }] }],
      totals: { ok: 1, none: 1 },
      unread: [{ file: join(root, "t.yml") }],
    });
  }, 60_000);
});
