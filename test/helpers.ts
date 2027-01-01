import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { stringify } from "yaml";
import type { Identity } from "../src/core/acl.js";
import { loadRepo, type Repo } from "../src/core/repo.js";
import type { KnowledgeService } from "../src/core/service.js";

/** Pinned clock for every SLA-dependent test (AGENTS.md: tests never use real time). */
export const NOW = new Date("2026-11-02T12:00:00Z");
export const ACME = "examples/acme";
/**
 * How long a test waits for an edit to reach a call of a watching loader: its watcher's report, or
 * else the stat sweep's, WATCH_SWEEP_MS after the last. The claim is that it arrives, not how
 * soon: macOS delivered a report 14.7 s late on a machine busy with file events (FSEvents at a
 * full core, 2026-11-29), or never.
 */
export const WATCH_EVENT_MS = 30_000;

/**
 * How long a test waits for a new watcher's first report. Nothing says when its stream starts,
 * and a write before then is never reported: with fseventsd busy, new streams reported their
 * first write 1.3 to 89 s after watch(), at loads of 6 to 20 (2026-12-02). A dead watcher never
 * reports.
 */
export const WATCH_START_MS = 120_000;

/**
 * Rewrite a file the loader doesn't read, under `dir`, until the watcher there has reported a
 * change (`live`), up to WATCH_START_MS: a write before its stream runs isn't reported, and on a
 * machine busy with file events some after it aren't either.
 */
export async function untilReported(dir: string, live: () => boolean): Promise<void> {
  const end = Date.now() + WATCH_START_MS;
  while (!live()) {
    if (Date.now() > end) throw new Error(`the watcher on ${dir} reported none of ${WATCH_START_MS} ms of writes`);
    writeFileSync(join(dir, ".watch-probe"), String(Date.now()));
    await new Promise((r) => setTimeout(r, 200));
  }
}

export const BASE_FM = {
  title: "A page",
  id: "a-page",
  type: "guide",
  status: "canonical",
  owner_team: "platform",
  last_verified: "2026-10-15",
  review_every: "90d",
};

export const DEFAULT_CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n";
export const DEFAULT_CODEOWNERS = "/knowledge/ @acme/platform\n";
export const INDEX = { "knowledge/index.md": page({ id: "index", title: "Index" }) };

/** Render a markdown page with frontmatter; `null` values drop a field. */
export function page(fm: Record<string, unknown> = {}, body = "# Body\n"): string {
  const merged = Object.fromEntries(Object.entries({ ...BASE_FM, ...fm }).filter(([, v]) => v !== null));
  return `---\n${stringify(merged)}---\n${body}`;
}

/** Write files into a fresh temp repo and load it through the real loader. */
export function makeRepo(files: Record<string, string>, opts: { config?: string; codeowners?: string | null } = {}): Repo & { cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "docsworth-test-"));
  const all: Record<string, string> = {
    ".knowledge/config.yaml": opts.config ?? DEFAULT_CONFIG,
    ...(opts.codeowners === null ? {} : { CODEOWNERS: opts.codeowners ?? DEFAULT_CODEOWNERS }),
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return Object.assign(loadRepo(root), { cleanup: () => rmSync(root, { recursive: true, force: true }) });
}

/** A disposable copy of the acme example, for tests that mutate it. */
export function copyAcme(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "docsworth-acme-"));
  // Not this machine's local state (a mirror cache from `npx tsx scripts/mirror-fixture.ts`,
  // or the usage log a local `docsworth` run writes, say): tests start from the tracked
  // example only, as they do in CI.
  cpSync(ACME, root, { recursive: true, filter: (src) => !/[\\/]\.knowledge[\\/](mirror|audit|cache|usage\.jsonl)([\\/]|$)/.test(src) });
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** The acme example with github.repo set, so GitHub (or FakeGitHub) is the ACL authority. */
export function acmeOnGitHub(repo = "acme/knowledge"): { root: string; cleanup: () => void } {
  const copy = copyAcme();
  const cfg = join(copy.root, ".knowledge/config.yaml");
  writeFileSync(cfg, readFileSync(cfg, "utf8").replace("# repo: acme/knowledge", `repo: ${repo}`));
  return copy;
}

/** Verify page `id` as an agent does: it reads the page, its text included, then verifies what it read. */
export async function readAndVerify(service: KnowledgeService, id: string) {
  await service.read({ id, include_stale: true });
  return service.verify({ id });
}

/** `service` as the web app reaches it: over HTTP, where the version it sends is taken (verify). */
export function overHttp(service: KnowledgeService): KnowledgeService {
  service.surface = "http";
  return service;
}

/** An identity source that always answers with the same identity (no GitHub). */
export function fixedIdentity(identity: Identity) {
  return { get: async () => identity, fresh: async () => identity, github: null };
}

/**
 * Milliseconds on this thread's own CPU clock where Node has one (22.19+), else the wall clock
 * (CI's Node 22.12). Another process's load moves the wall clock and not this one: on a shared
 * machine, timed one after the other, the 1 MB references case read 1.4× to 4.6× prose by the
 * wall clock (6.6× once, failing at 4.5×) and 2.7× to 3.2× by this one, under every load tried;
 * and at a load of 120, the 64 KB mirror cases that floor at 150 ms and 250 ms took 98 to 274 ms
 * by the wall clock, 21 to 69 ms by this one.
 */
export const threadMs: () => number =
  typeof process.threadCpuUsage === "function"
    ? () => {
        const { user, system } = process.threadCpuUsage();
        return (user + system) / 1000;
      }
    : () => performance.now();

/**
 * `text`, each line ending in its number, as long as it was: prose to hold a hostile text against. A page says a thing
 * once, and redaction reads a line said again once (`lineReader`), so the same line over and over measures no page.
 */
export const numbered = (text: string): string => text.split("\n").map((l, i) => l.slice(0, Math.max(0, l.length - `${i}`.length)) + `${i}`.slice(0, l.length)).join("\n");

/**
 * The best of up to three runs of `run` on each of `texts`, by `clock`, the texts taken in turns
 * (each once, then each again): an input-size check holds a hostile text's time against prose
 * of the same size, and taken one text after another, a stretch of load could fall on every run
 * of one and none of the other. Every text runs in each round, so they stay in turns; the rounds
 * stop once every text has had a run under 50 ms.
 */
export function bestInTurns<T extends string[]>(run: (text: string) => unknown, texts: [...T], clock = threadMs): { [K in keyof T]: number } {
  const ms = texts.map(() => Infinity);
  for (let i = 0; i < 3 && ms.some((m) => m >= 50); i++) {
    texts.forEach((text, k) => {
      const t0 = clock();
      run(text);
      ms[k] = Math.min(ms[k]!, clock() - t0);
    });
  }
  return ms as { [K in keyof T]: number };
}

/**
 * Polls `ok` until it holds or `ms` pass, and says which, so a test fails on its assertion
 * rather than its timeout. The default is long: a loaded machine is slow to start node and to
 * close an fs watcher (seconds, with fseventsd busy), and the wait costs nothing on a pass.
 */
export async function until(ok: () => boolean, ms = 60_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (ok()) return true;
  return ok();
}

/**
 * Arguments for node that have the process sent SIGTERM the moment it has written `line` to stderr, before anything
 * after that write runs: a program that waits for the line and stops it at once, at its quickest. Sent from outside,
 * the signal came too late to matter in five runs of six.
 */
export const stoppedAt = (line: string): string[] => [
  "--import",
  `data:text/javascript,${encodeURIComponent(`
    const write = process.stderr.write.bind(process.stderr);
    let sent = false;
    process.stderr.write = (text, ...rest) => {
      const wrote = write(text, ...rest);
      if (!sent && String(text).includes(${JSON.stringify(line)})) {
        sent = true;
        process.kill(process.pid, "SIGTERM");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
      return wrote;
    };`)}`,
];

/** How a child process ended, or "still running" after `ms`, rather than a test timeout. */
export function exitOf(child: ChildProcess, ms = 60_000): Promise<{ code: number | null; signal: NodeJS.Signals | null } | "still running"> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done({ code: child.exitCode, signal: child.signalCode });
    const timer = setTimeout(() => done("still running"), ms);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      done({ code, signal });
    });
  });
}

/** A child process stand-in: what was spawned, and what it was sent. */
export function fakeSpawn() {
  const calls: { command: string; args: readonly string[]; stdin: string; child: FakeChild }[] = [];
  const spawn = ((command: string, args: readonly string[]) => {
    const child = new FakeChild();
    const call = { command, args, stdin: "", child };
    child.stdin.on("data", (d: Buffer) => (call.stdin += d.toString()));
    calls.push(call);
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { spawn, calls };
}

export class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed: string[] = [];
  kill(signal: NodeJS.Signals) {
    this.killed.push(signal);
    return true;
  }
  finish(code: number | null, out = "", err = "") {
    this.stdout.end(out);
    this.stderr.end(err);
    this.exitCode = code;
    setImmediate(() => this.emit("close", code, code === null ? "SIGTERM" : null));
  }
}

/**
 * A write's answer that must be a pull request (GitHub mode), narrowed to that kind: the write tools
 * answer a pull request or, in local mode, the folder changed. Asserts it at run time too.
 */
export function asPr<T extends object>(answer: T): Extract<T, { pr_url: string }> {
  if (!("pr_url" in answer) || typeof answer.pr_url !== "string") throw new Error(`expected a pull request, got ${JSON.stringify(answer)}`);
  return answer as Extract<T, { pr_url: string }>;
}
