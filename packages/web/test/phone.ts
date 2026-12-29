import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Identity } from "../../../src/core/acl.js";
import { startServer } from "../../../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW, page } from "../../../test/helpers.js";
import { type Chrome, until } from "../../extension/test/cdp.js";

// The web app in a tab with a phone's size, touch and name: every screen there is, and a walk over them
// that measures each (phone-page.js, in the page). For phone.e2e.test.ts.

const IN_PAGE = readFileSync(fileURLToPath(new URL("./phone-page.js", import.meta.url)), "utf8");

/** What a tab says it is, and what it has that Chrome's hasn't. */
interface Named {
  userAgent: string;
  platform: string;
  script?: string;
}
const ANDROID: Named = { userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36", platform: "Linux armv81" };
/** Chrome on Android calling itself a computer's, as a tablet's may. (A phone asked for the desktop site also draws the page at under half its size, which this doesn't.) */
export const ANDROID_AS_DESKTOP: Named = { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36", platform: "Linux armv81" };
export const IPHONE: Named = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1", platform: "iPhone" };
/** Docsworth on its home screen, which counts what it asks to keep. */
export const IPHONE_HOME: Named = {
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  platform: "iPhone",
  script: `Object.defineProperty(navigator, "standalone", { value: true }); window.__asked = 0; StorageManager.prototype.persist = async () => (window.__asked++, false);`,
};

export type Size = readonly [width: number, height: number];
export const PHONE: Size = [375, 812];
export const SIDEWAYS: Size = [812, 375];
export const TABLET: Size = [820, 1180];
/** The last of the phones is a large one on its side, as wide as a computer's window. */
export const SIZES: readonly Size[] = [[320, 700], [360, 780], PHONE, [412, 915], SIDEWAYS, [932, 430], TABLET];

export const RULES = {
  sideways: "scrolls no screen sideways",
  fields: "gives every field text of 16 px or more, so tapping one doesn't zoom the page",
  targets: "gives every control 44 px to press, and a link in a list 24 px",
  hidden: "hides nothing until a mouse is over it",
};
export type Rule = keyof typeof RULES;
/** What breaks each rule, a line each: the screen, its size, and what. */
export type Found = Record<Rule, string[]>;

/** For Chrome.launch, or of several windows all but some would run as ones in the background do: timers once a second. */
export const ALL_IN_FRONT = ["--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"];

export class Tab {
  private constructor(
    readonly chrome: Chrome,
    readonly session: string,
  ) {}

  /** `apart` gives it storage and a cache of its own, as an iPhone gives each app on its home screen. */
  static async open(chrome: Chrome, named = ANDROID, apart = false): Promise<Tab> {
    const context = apart ? await chrome.send<{ browserContextId: string }>("Target.createBrowserContext") : {};
    // A window of its own: a tab behind another draws no frames.
    const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank", newWindow: true, ...context }, undefined, 60_000);
    const session = await chrome.attach(targetId);
    await chrome.send("Page.enable", {}, session);
    await chrome.send("Security.setIgnoreCertificateErrors", { ignore: true }, session); // the team server's test certificate
    await chrome.send("Page.addScriptToEvaluateOnNewDocument", { source: IN_PAGE }, session);
    if (named.script) await chrome.send("Page.addScriptToEvaluateOnNewDocument", { source: named.script }, session);
    await chrome.send("Emulation.setUserAgentOverride", { userAgent: named.userAgent, platform: named.platform }, session);
    const tab = new Tab(chrome, session);
    await tab.resize(PHONE);
    return tab;
  }

  run<T>(expression: string): Promise<T> {
    return this.chrome.eval<T>(this.session, expression).catch((e: Error) => {
      throw new Error(`${expression.slice(0, 120)}: ${e.message}`);
    });
  }

  /** Without `touch`, a computer's window, with a mouse. */
  async resize([width, height]: Size, touch = true): Promise<void> {
    await this.chrome.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: touch }, this.session);
    await this.chrome.send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: touch ? 5 : 1 }, this.session);
  }

  /** Waits for each of `selectors` to be there. */
  async until(selectors: readonly string[], ms = 30_000): Promise<void> {
    let missing: string[] = [];
    await until("it", async () => {
      missing = await this.run<string[]>(`${JSON.stringify(selectors)}.filter((s) => !document.querySelector(s))`);
      return missing.length ? undefined : true;
    }, ms).catch(async () => {
      const text = await this.run<string>("location.pathname + ': ' + document.body.innerText.replace(/\\s+/g, ' ').slice(0, 400)").catch(String);
      throw new Error(`no ${missing.join(", ")} at ${text}`);
    });
  }

  /** Goes to `url`, checks by `has` that it's the screen meant, and waits for it to be done. */
  async go(url: string, has: readonly string[]): Promise<void> {
    await this.chrome.send("Page.navigate", { url }, this.session);
    await this.until(has);
    if (!(await this.run<boolean>("__phone.settle()"))) throw new Error(`${url} never settled`);
  }

  async shot(file: string): Promise<void> {
    writeFileSync(file, Buffer.from((await this.chrome.send("Page.captureScreenshot", { format: "png" }, this.session)).data, "base64"));
  }
}

/** What to press on a screen, and what that shows. */
interface Press {
  press: string;
  shows: string[];
}
export type Screen = [name: string, path: string, has: string[], then?: Press];
const click = (selector: string, ...shows: string[]): Press => ({ press: `document.querySelector(${JSON.stringify(selector)}).click()`, shows });
export const button = (label: string, ...shows: string[]): Press => ({ press: `[...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)})).click()`, shows });

/** Every screen of a repository, `from` and `to` being two versions of the probe page. */
export const screens = (from: string, to: string): Screen[] => [
  ["overview", "/", [".dw-tiles", ".dw-dead-links .dw-task-text"]],
  ["all pages", "/pages", [".dw-index tbody tr"]],
  ["page", "/p/gd-phone", ["#dw-comments textarea", ".dw-diagram > img", ".dw-copy", ".dw-sort"]],
  ["page: Contents", "/p/gd-phone", [".dw-toc a"], { press: `document.querySelector(".dw-contents").open = true`, shows: [".dw-contents[open] .dw-toc a"] }],
  ["page: More", "/p/gd-phone", [".dw-more-toggle"], click(".dw-more-toggle", ".dw-more-panel:not([hidden]) .dw-retire")],
  ["page: full size", "/p/gd-phone", [".dw-diagram > img[role=button]"], click(".dw-diagram > img", "dialog[open] img")],
  ["page: choosing words", "/p/gd-phone", [".dw-choose-open"], click(".dw-choose-open", ".dw-choose-words input")],
  ["page: menu", "/p/gd-phone", [".dw-menu"], click(".dw-menu", "#dw-sidebar:not([hidden]) .dw-tree a")],
  ["page: Find", "/p/gd-phone", [".dw-qo-open"], click(".dw-qo-open", ".dw-qo li")],
  ["runbook", "/p/rb-deploy-prod", ["#dw-comments textarea"]],
  ["runbook: working through it", "/p/rb-deploy-prod", [".dw-steps button", "#dw-comments textarea"], button("Work through the steps", ".dw-step", ".dw-steps [role=status]")],
  [
    "page: long tables",
    "/p/gd-tables",
    [".dw-table-filter > input", "#dw-comments textarea"],
    { press: `(() => { const field = document.querySelector(".dw-table-filter > input"); field.value = "eu"; field.dispatchEvent(new Event("input", { bubbles: true })); })()`, shows: [".dw-table-filter[data-said]"] },
  ],
  ["page: a change", "/p/gd-phone", [".dw-history button", "#dw-comments textarea"], click(".dw-history button", ".dw-change .dw-diff")],
  ["version", `/p/gd-phone/version/${from}`, [".dw-old-nav"]],
  ["compare", `/p/gd-phone/compare/${from}/${to}`, [".dw-diff", ".dw-compare-pick option:nth-child(2)"]],
  ["page graph", "/p/gd-phone/graph", [".dw-graph circle"]],
  ["graph", "/graph", [".dw-graph circle"]],
  ["folder", "/folder?path=runbooks", [".dw-folder-pages li"]],
  ["folder: moving it", "/folder?path=runbooks", [".dw-folder-tools button"], button("Move folder", ".dw-move-folder input")],
  ["team", "/t/platform", [".dw-main h1 + *"]],
  ["search", "/search?q=deploy", [".dw-result"]],
  ["search: nothing found", "/search?q=canary&type=adr&folder=guides", [".dw-instead button", ".dw-instead a"]],
  ["capture", "/capture", [".dw-form input", ".dw-editor-host:not([hidden])"]],
  [
    "capture: Replaces",
    "/capture",
    ["#dw-replaces", ".dw-editor-host:not([hidden])"],
    {
      press: `(async () => {
        const field = document.querySelector("#dw-replaces");
        const type = (text) => { field.value = text; field.dispatchEvent(new Event("input", { bubbles: true })); };
        type("deploy");
        while (!document.querySelector(".dw-pick-list li")) await new Promise((r) => setTimeout(r, 50));
        document.querySelector(".dw-pick-list li").click();
        type("rb-");
      })()`,
      shows: [".dw-picked button", ".dw-pick-list li"],
    },
  ],
  ["editor", "/p/gd-phone/edit", [".dw-editor-host:not([hidden])"]],
  ["editor: a link that leads nowhere", "/p/gd-tables/edit", [".dw-editor-host:not([hidden])", ".dw-link-check p"]],
  ["editor: menu", "/p/gd-phone/edit", [".dw-menu"], click(".dw-menu", "#dw-sidebar:not([hidden]) .dw-nav a")],
  ["editor: Find", "/p/gd-phone/edit", [".dw-tool-find"], click(".dw-tool-find", ".dw-editor-host:not([hidden])")],
  ["editor: Details", "/p/gd-phone/edit", [".dw-title-field button"], click(".dw-title-field button", ".dw-more-fields:not([hidden]) input")],
  ["settings", "/settings", [".dw-shortcuts"]],
  // Last: the tab keeps the list, so its pages have the bar from here on.
  ["page: going through a list", "/pages?type=guide", [".dw-go-through button"], button("Go through these", ".dw-pile button", "#dw-comments textarea")],
];

/** Measures each of `list` at every size, `tabs` sharing the list out; `seen` is told of each. */
export async function walk(list: readonly Screen[], base: string, tabs: readonly Tab[], seen: (screen: string, size: Size, found: Found, tab: Tab) => void | Promise<void>, sizes = SIZES): Promise<void> {
  const left = [...list];
  await Promise.all(
    tabs.map(async (tab) => {
      for (let next = left.shift(); next; next = left.shift()) {
        const [name, path, has, then] = next;
        await tab.resize(PHONE);
        await tab.go(`${base}${path}`, has);
        const press = async () => {
          if (!then) return;
          await tab.run(then.press);
          await tab.until(then.shows);
          await tab.run("__phone.settle()");
        };
        await press();
        for (const size of sizes) {
          await tab.resize(size);
          await tab.run("__phone.frames()");
          // A phone's menu closes as the window becomes a larger one's, which has the tree.
          if (name === "page: menu" && !(await tab.run<boolean>(`Boolean(document.querySelector("#dw-sidebar:not([hidden])"))`))) await press();
          await seen(name, size, await tab.run<Found>("__phone.measure()"), tab);
        }
      }
    }),
  );
}

const PROBE = page(
  { id: "gd-phone", title: "A page for the phone test with a rather long title", type: "guide", status: "canonical", owner_team: "platform", last_verified: "2026-10-20", review_every: "90d", labels: ["phone", "test"] },
  `# A page for the phone test

Some words to select and comment on, long enough to wrap over a few lines on a narrow screen, with a link to [the glossary](../glossary.md).

## A wide table

| Service | Owner | Region | Runbook | Last incident | Error budget left |
|---|---|---|---|---|---|
| payments-api | payments | us-east-1 | rb-payments-webhook-backlog | 2026-10-04 | 62.5% |
| ledger-writer | payments | eu-west-1 | rb-payments-refund-failures | 2026-09-12 | 91.0% |

## A code block

\`\`\`bash
kubectl -n payments rollout status deployment/payments-api --timeout=300s && kubectl -n payments get pods -l app=payments-api -o wide
\`\`\`

- [ ] An open task on this page
- [x] A done task

<details>
<summary>A collapsible section</summary>

Its text.

</details>

## A diagram

\`\`\`mermaid
flowchart LR
  A[Client] --> B[Gateway] --> C[Payments] --> D[Ledger] --> E[Postgres]
\`\`\`
`,
);

/** Many screens long: the editor draws only the lines near what shows. */
const LONG = page(
  { id: "gd-long", title: "A long page", type: "guide", status: "canonical", owner_team: "platform", last_verified: "2026-10-20", review_every: "90d" },
  `# A long page\n${Array.from({ length: 80 }, (_, n) => `\n## Section ${n + 1}\n\n${"Words enough to wrap over several lines on a narrow screen. ".repeat(1 + (n % 5))}\n`).join("")}`,
);

/** Two tables longer than any phone, one of them wider too, though not than a page in a large window in any font, and a link to no page. */
const TABLES = page(
  { id: "gd-tables", title: "Long tables", type: "guide", status: "canonical", owner_team: "platform", last_verified: "2026-10-20", review_every: "90d" },
  `# Long tables

Instead of [the old list](./old-list-of-every-host-there-is-in-production.md).

- [x] Tables written

- [ ] Tables read

| Host | Port |
| --- | --- |
${Array.from({ length: 40 }, (_, n) => `| host-${n + 1} | ${8000 + n} |`).join("\n")}

After the first.

| Service | Owner | Region | Last incident |
|---|---|---|---|
${Array.from({ length: 40 }, (_, n) => `| payments-service-${n + 1} | payments | ${n % 2 ? "eu-west-1" : "us-east-1"} | 2026-10-04 |`).join("\n")}

${"Words after it, so the page goes on past the tables. ".repeat(80)}
`,
);

/** On the page's owning team, so every screen has all its controls. */
const PERSON: Identity = { mode: "local", login: "Robin", teams: new Set(["platform"]), repoAccess: true, canWrite: true };

/** Who changed the probe page: a name wider than any phone held upright, with nowhere to break a line. */
const AUTHOR = "averylongsinglewordusernamewithnowheretobreakaline";

/** The example repository with the probe page in it, twice changed, served with the app in `webRoot`. */
export async function servePhone(webRoot: string) {
  const acme = copyAcme();
  const at = join(acme.root, "knowledge/guides");
  mkdirSync(at, { recursive: true });
  // At one time, so each run's commits have the same names.
  const env = { ...process.env, GIT_AUTHOR_DATE: "2026-10-20T12:00:00Z", GIT_COMMITTER_DATE: "2026-10-20T12:00:00Z" };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: acme.root, env, encoding: "utf8" }).trim();
  // `--author`, since git's own variables, where they're set, go before `user.name`.
  const commit = (message: string) => git("commit", "-qam", message, "--author", `${AUTHOR} <test@example.com>`);
  git("init", "-q");
  writeFileSync(join(at, "phone.md"), PROBE);
  writeFileSync(join(at, "long.md"), LONG);
  writeFileSync(join(at, "tables.md"), TABLES);
  git("add", "-A");
  commit("one");
  const from = git("rev-parse", "HEAD");
  writeFileSync(join(at, "phone.md"), `${PROBE}\n## Added later\n\nA new paragraph, long enough to wrap on a phone, so the change has something to show beside the old one.\n`);
  commit("two");
  const to = git("rev-parse", "HEAD");
  const token = randomBytes(32).toString("base64url");
  const serve = await startServer({ root: acme.root, identity: fixedIdentity(PERSON), who: PERSON, audit: null, includeQueries: false, now: () => NOW, port: 0, token, extensions: new Set(), webRoot, log: () => {} });
  return {
    /** The probe page's file, for someone else to change. */
    probe: join(at, "phone.md"),
    origin: `http://127.0.0.1:${serve.port}`,
    token,
    from,
    to,
    async close() {
      await serve.close();
      acme.cleanup();
    },
  };
}
