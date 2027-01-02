// Takes the README's pictures of the web app again, in light and dark, after a change to how it looks:
//
//   npm run build && npx tsx packages/web/scripts/readme-shots.ts [--out docs/images]
//
// It's the real app, built, in a real Chrome, over the example's pages with its dates moved to the day below, a folder of
// incidents and a diagram added, and the tests' stand-in for GitHub. So the pictures need no account and show nobody's pages.
// A step whose text isn't on the page fails, naming it, and the pictures are written only once all of them are taken.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "../../../src/core/config.js";
import { withoutGitRedirects } from "../../../src/core/git.js";
import { GitHubClient } from "../../../src/core/github.js";
import { IdentityProvider } from "../../../src/core/identity.js";
import { startServer } from "../../../src/core/serve/server.js";
import { Chrome, findChrome, until } from "../../extension/test/cdp.js";
import { FakeGitHub } from "../../../test/fake-github.js";
import { FakeSourceRepos } from "../../../test/fake-source-repos.js";
import { NOW as EXAMPLE_DAY } from "../../../test/helpers.js";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const TODAY = new Date("2027-01-01T17:00:00Z");
const [WIDTH, HEIGHT, MARGIN] = [1280, 800, 8]; // the browser's own margin round the app is left out of the picture

// ---- The files two runbooks follow, in another repository. The second changed after its runbook was verified.

const ROLLOUT = "strategy:\n  canary:\n    steps:\n      - setWeight: 5\n      - setWeight: 25\n      - setWeight: 100\n";
const ROLLBACK = `#!/usr/bin/env bash
# Return a service to an earlier version. Skips the canary.
set -euo pipefail
service="$1"; sha="$2"

shipyard rollback "$service" --env prod --to "$sha"
shipyard status "$service" --wait
`;
const ROLLBACK_NOW = ROLLBACK.replace("shipyard rollback", '# Jobs kept writing to the new schema during the last rollback.\nshipyard jobs pause "$service"\nshipyard rollback').replace(
  "--wait\n",
  '--wait\nshipyard jobs resume "$service"\n',
);

const sources = new FakeSourceRepos();
sources.add("acme/shipyard", { id: 9001 });
const shipyard = (rollback: string, at: string) => sources.commit("acme/shipyard", { "deploy/rollout.yaml": ROLLOUT, "deploy/rollback.sh": rollback }, undefined, { at });
const named = shipyard(ROLLBACK.replace(" --wait", ""), "2026-11-20T15:00:00Z");
const verified = shipyard(ROLLBACK, "2026-12-01T15:00:00Z");
shipyard(ROLLBACK_NOW, "2026-12-19T15:00:00Z");

// ---- The pages.

const DIAGRAM = "```mermaid\nflowchart LR\n  A[Merge to main] --> B[Staging, 30 min]\n  B --> C[Canary 5%]\n  C --> D[25%]\n  D --> E[100%]\n  C -. errors .-> F[Abort]\n  D -. errors .-> F\n```\n\n";
const INCIDENTS: [id: string, title: string, severity: string, state: string, started: string, services: string, what: string][] = [
  ["webhook-delays", "Webhooks delayed 40 minutes", "sev2", "open", "2026-12-30", "payments", "Merchants got webhooks up to 40 minutes late after the dispatcher lost its queue."],
  ["ledger-recon", "Ledger reconciliation mismatch", "sev2", "fixing", "2026-12-27", "ledger, payments", "The nightly reconciliation found 112 settlements with no journal line."],
  ["checkout-latency", "Checkout latency above 2 s", "sev3", "fixing", "2026-12-22", "checkout", "p99 latency on checkout rose after a cache flush at peak."],
  ["eu-card-declines", "EU card payments declined", "sev1", "closed", "2026-12-15", "payments", "EU cards were declined for 18 minutes when the fallback provider's certificate expired."],
  ["bad-deploy", "Bad deploy reached 100%", "sev2", "closed", "2026-12-08", "checkout, payments", "A deploy passed its canary and failed at full traffic. It was rolled back in 9 minutes."],
  ["cdn-stale-assets", "Old assets served after release", "sev3", "closed", "2026-11-29", "web", "The CDN kept the previous release's scripts for an hour."],
];
const COLLECTION = `collections:
  - folder: incidents
    fields:
      severity: { type: select, options: [sev1, sev2, sev3] }
      state: { type: select, options: [open, fixing, closed] }
      started: { type: date }
      services: { type: list }
    sort: -started
    group: state
`;

/** The knowledge repository at `root`, with a few weeks of history. */
function makeKnowledge(root: string): void {
  cpSync(join(REPO, "examples/acme"), root, { recursive: true, filter: (f) => !/questions.*\.yaml$|mirror-fixture|\.knowledge[\\/](mirror|audit|cache|usage)/.test(f) });
  const edit = (path: string, old: string, now: string) => {
    const text = readFileSync(join(root, path), "utf8");
    if (text.split(old).length !== 2) throw new Error(`${path}: expected one ${JSON.stringify(old)}`);
    writeFileSync(join(root, path), text.replace(old, () => now));
  };
  const git = (args: string[], env = {}) => execFileSync("git", ["-C", root, "-c", "commit.gpgsign=false", ...args], { env: { ...withoutGitRedirects(process.env), ...env } });
  const commit = (who: string, day: string, subject: string) => {
    git(["add", "-A"]);
    const [at, email] = [`${day}T15:00:00Z`, `${who.toLowerCase()}@acme.example`];
    git(["commit", "-qm", subject], { GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  };

  // As many days since each page was verified as the example has on the day it's pinned to.
  const later = Math.floor((TODAY.getTime() - EXAMPLE_DAY.getTime()) / 864e5) * 864e5;
  for (const f of readdirSync(join(root, "knowledge"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md"))) {
    const path = join(root, "knowledge", f);
    writeFileSync(path, readFileSync(path, "utf8").replace(/^last_verified: (\S+)$/m, (_, day) => `last_verified: ${new Date(Date.parse(day) + later).toISOString().slice(0, 10)}`));
  }
  edit(".knowledge/config.yaml", "# repo: acme/knowledge", "repo: acme/knowledge");
  edit(".knowledge/config.yaml", "mirror:\n", `${COLLECTION}mirror:\n`);
  edit("CODEOWNERS", "/knowledge/security/", "/knowledge/incidents/           @acme/sre\n/knowledge/security/");
  mkdirSync(join(root, "knowledge/incidents"));
  for (const [id, title, severity, state, started, services, what] of INCIDENTS) {
    const fields = `fields:\n  severity: ${severity}\n  state: ${state}\n  started: ${started}\n  services: [${services}]\n`;
    const head = `title: ${title}\nid: inc-${id}\ntype: guide\nstatus: canonical\nowner_team: sre\nlast_verified: 2026-12-31\nreview_every: 180d\ndescription: ${what}\n${fields}`;
    writeFileSync(join(root, `knowledge/incidents/${id}.md`), `---\n${head}---\n# ${title}\n\n${what}\n`);
  }

  // Each of the two runbooks names its file, then is verified against it, in a commit of its own.
  const [deploy, rollback] = ["knowledge/runbooks/deploy-production.md", "knowledge/runbooks/rollback-deploy.md"];
  edit(deploy, "## When to use", `${DIAGRAM}## When to use`);
  for (const [path, file, day] of [[deploy, "deploy/rollout.yaml", "2026-12-14"], [rollback, "deploy/rollback.sh", "2026-12-09"]] as const) {
    edit(path, `last_verified: ${day}`, "last_verified: 2026-11-21");
    edit(path, "description:", `source_of_truth: code\nsources:\n  - repo: acme/shipyard\n    path: ${file}\n    commit: ${named}\ndescription:`);
  }
  git(["init", "-q", "-b", "main"]);
  commit("Priya", "2026-11-21", "Acme's knowledge");
  for (const [who, path, day] of [["Sam", rollback, "2026-12-09"], ["Priya", deploy, "2026-12-14"]] as const) {
    edit(path, "last_verified: 2026-11-21", `last_verified: ${day}`);
    edit(path, named, verified);
    commit(who, day, "Verify a runbook");
  }
  git(["remote", "add", "origin", "https://github.com/acme/knowledge.git"]);
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
}

// ---- The pictures: where each is, and what's done there first.

/** What a picture's steps can do in its tab. */
interface Tab {
  shows(text: string): Promise<unknown>;
  click(name: string): Promise<unknown>;
  /** Types `keys` after the editor's line that ends with `line`, out of its list: the first Enter starts an item, the second ends the list. */
  typeAfter(line: string, keys: string): Promise<unknown>;
}
const SHOTS: Record<string, { at: string; steps(tab: Tab): Promise<unknown> }> = {
  page: {
    at: "/p/rb-deploy-prod",
    steps: async (t) => (await t.shows("unchanged"), await t.shows("Diagram source")),
  },
  board: { at: "/folder?path=incidents", steps: (t) => t.shows("Webhooks delayed 40 minutes\n") },
  source: {
    at: "/p/rb-rollback-deploy",
    steps: async (t) => (await t.click("Show what changed in deploy/rollback.sh"), await t.shows("shipyard jobs resume")),
  },
  editor: {
    at: "/p/rb-rollback-deploy/edit",
    steps: async (t) => (await t.typeAfter("channel if one is open.", "/"), await t.shows("Collapsible section")),
  },
};

const { values } = parseArgs({ options: { out: { type: "string", default: join(REPO, "docs/images") } } });
const path = findChrome();
if (!path) throw new Error("needs Chrome: set CHROME_PATH");
const out = resolve(values.out);
mkdirSync(out, { recursive: true });
const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-shots-")));
process.env.GIT_ALLOW_PROTOCOL = "file"; // the app fetches comments: never from the real GitHub, where the name may be somebody's
let chrome: Chrome | undefined;
let serving: Awaited<ReturnType<typeof startServer>> | undefined;
try {
  const browser = (chrome = Chrome.launch(path, { args: ["--hide-scrollbars"] }));
  makeKnowledge(root);
  const github = new FakeGitHub("acme/knowledge", "acme", { sam: { login: "sam", teams: ["platform"], push: true } }, root);
  github.sources = sources;
  const identity = new IdentityProvider(loadConfig(root), new GitHubClient("sam", { fetch: github.fetch }));
  const token = randomBytes(32).toString("base64url");
  const webRoot = join(REPO, "dist/web");
  serving = await startServer({ root, identity, who: await identity.get(), audit: null, includeQueries: false, now: () => TODAY, port: 0, token, extensions: new Set(), webRoot, log: () => {} });

  /** One picture, in a browser context of its own. */
  const shoot = async (name: string, theme: "light" | "dark") => {
    const { browserContextId } = await browser.send("Target.createBrowserContext");
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
    const tab = await browser.attach(targetId);
    const js = <T>(f: string) => browser.eval<T>(tab, f);
    await browser.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2, mobile: false }, tab);
    await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] }, tab);
    await browser.send("Emulation.setFocusEmulationEnabled", { enabled: true }, tab);
    const { at, steps } = SHOTS[name]!;
    await browser.send("Page.navigate", { url: `http://127.0.0.1:${serving!.port}${at}#t=${token}` }, tab);
    const wait = (what: string, probe: string) => until(`${name}: ${what}`, async () => ((await js(probe)) ? true : undefined), 8_000);
    await steps({
      // The editor and its menus are in a shadow root, whose text the body's leaves out.
      shows: (text) => wait(`"${text.trim()}"`, `[document.body, ...[...document.querySelectorAll("*")].flatMap((e) => (e.shadowRoot ? [...e.shadowRoot.children] : []))].some((e) => (e.innerText ?? "").includes(${JSON.stringify(text)}))`),
      click: (label) => wait(`a button "${label}"`, `(() => { const b = [...document.querySelectorAll("button, a")].find((e) => [e.ariaLabel, e.innerText].includes(${JSON.stringify(label)})); b?.click(); return !!b; })()`),
      typeAfter: async (line, keys) => {
        const end = `(() => { const l = [...(document.querySelector(".dw-editor-host")?.shadowRoot?.querySelectorAll(".cm-line") ?? [])].find((e) => e.textContent.endsWith(${JSON.stringify(line)})); if (!l) return null; const r = document.createRange(); r.selectNodeContents(l); const b = [...r.getClientRects()].at(-1); return { x: b.right + 2, y: b.top + b.height / 2 }; })()`;
        await wait(`the line ending "${line}"`, end);
        const point = await js<{ x: number; y: number }>(end);
        for (const type of ["mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 }, tab);
        for (const key of ["\r", "\r", ...keys]) for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: key === "\r" ? "Enter" : key, ...(key === "\r" ? { code: "Enter", windowsVirtualKeyCode: 13 } : {}), ...(type === "keyDown" ? { text: key } : {}) }, tab);
      },
    });
    // Nothing is on its way any more: every image loaded, and the page's text as it was half a second ago.
    await wait("the page to settle", `(async () => { const was = document.body.innerText; await new Promise((r) => setTimeout(r, 500)); return was === document.body.innerText && !/Checking|Loading/.test(was) && [...document.images].every((i) => i.complete && i.naturalWidth > 0); })()`);
    const y = Math.max(MARGIN, await js<number>("scrollY"));
    const { data } = await browser.send("Page.captureScreenshot", { format: "webp", quality: 88, clip: { x: MARGIN, y, width: WIDTH - 2 * MARGIN, height: HEIGHT - 2 * MARGIN, scale: 1 } }, tab);
    await browser.send("Target.disposeBrowserContext", { browserContextId });
    return { file: join(out, `${name}-${theme}.webp`), picture: Buffer.from(data, "base64") };
  };
  for (const { file, picture } of await Promise.all(Object.keys(SHOTS).flatMap((name) => [shoot(name, "light"), shoot(name, "dark")]))) {
    writeFileSync(file, picture);
    console.log(`${file}: ${Math.round(picture.length / 1024)} KB`);
  }
} finally {
  await Promise.allSettled([chrome?.close(), serving?.close()]);
  rmSync(root, { recursive: true, force: true }); // made above, by mkdtemp
}
