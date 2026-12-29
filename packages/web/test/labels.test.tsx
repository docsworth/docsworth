import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient } from "@docsworth/ui";
import { render } from "preact";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { gitAt } from "../../../test/git-fixture.js";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// Labels and search's filters, against the real `docsworth serve` CLI on checkouts of a copy of
// examples/acme. The person is Luke, on platform and security by their own local.yaml, with writes on:
// they see the security pages, and not those for payments alone.

// Owned as CODEOWNERS says, so the overview lists none for review: that would taint a tab by itself.
const EXTRA: Record<string, string> = {
  "knowledge/keys/signing.md": page({ id: "rb-signing", title: "Signing keys", owner_team: "devex", acl: "security", applies_to: ["service:signing", "service:payments"], last_verified: "2026-10-20" }, "# Signing keys\n\nRotate before a deploy.\n"),
  // Only for `edit` below: in local mode an edit makes a page a draft, which the lists then show.
  "knowledge/onboarding/checklist.md": page({ id: "onb-checklist", title: "First-day checklist", owner_team: "devex", last_verified: "2026-10-20" }, "# First-day checklist\n\nTakes 30 minutes.\n"),
  "knowledge/float/float.md": page({ id: "rb-float", title: "Treasury float", owner_team: "payments", acl: "payments", applies_to: ["service:float"], last_verified: "2026-10-20" }),
};
/** What nothing on the screen may hold: the pages Luke can't see, and the label and folders only they have. */
const HIDDEN = /rb-float|Treasury float|service:float|float\/|>float<|Ledger service|services\/ledger/;

type Served = { origin: string; token: string; root: string; stop: () => Promise<void> };
async function serve(shallow: boolean): Promise<Served> {
  const acme = copyAcme();
  const g = gitAt(acme.root);
  g.write(EXTRA);
  g.commit("2025-09-01");
  // One runbook changed since: in October, a fortnight before the day served (2026-11-02).
  const rollback = "knowledge/runbooks/rollback-deploy.md";
  g.write({ [rollback]: `${readFileSync(join(acme.root, rollback), "utf8")}\nChecked with the deploy team.\n` });
  const head = g.commit("2026-10-19");
  if (shallow) writeFileSync(join(acme.root, ".git/shallow"), `${head}\n`);
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-labels-"));
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(join(home, "config", "docsworth", "local.yaml"), `name: Luke\nrepos:\n  - path: ${acme.root}\n    teams: [platform, security]\n`);
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", acme.root, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), GIT_CONFIG_NOSYSTEM: "1", DOCSWORTH_NO_GH_CLI: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const url = await new Promise<URL>((done, fail) => {
    let err = "";
    child.stderr!.on("data", (d: Buffer) => {
      err += d;
      const m = / at (http:\/\/127\.0\.0\.1:\d+\/#t=[A-Za-z0-9_-]{43})\n/.exec(err);
      if (m) done(new URL(m[1]!));
    });
    child.on("exit", (code) => fail(new Error(`serve exited ${code}: ${err}`)));
  });
  return {
    origin: url.origin,
    token: url.hash.slice(3),
    root: acme.root,
    stop: async () => {
      await new Promise<void>((r) => {
        child.once("exit", () => r());
        child.kill("SIGTERM");
      });
      acme.cleanup();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

let dated: Served;
let shallow: Served;
beforeAll(async () => {
  [dated, shallow] = await Promise.all([serve(false), serve(true)]);
}, 60_000);
afterAll(async () => {
  await Promise.all([dated?.stop(), shallow?.stop()]);
}, 30_000);

let containers: HTMLElement[] = [];
afterEach(() => {
  leave(...containers);
  containers = [];
  sessionStorage.clear();
});

/** Waits longer than vitest's second: a slow machine takes that long for a page and its lists. */
const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000 });
const setURL = (s: Served, path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${s.origin}${path}`);
const at = () => `${location.pathname}${location.search}`;

/** A tab of `s`'s app at `path`, with a session of its own, once it shows `text`. */
async function tab(path: string, text: string | RegExp, s = dated) {
  const client = new DocsworthClient({ url: s.origin, token: s.token });
  setURL(s, path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.textContent).toMatch(text));
  return { el, client };
}
/** Where the browser's Back lands: happy-dom keeps no history to go back in. */
const back = (s: Served, path: string) => {
  setURL(s, path);
  dispatchEvent(new PopStateEvent("popstate"));
};
const main = (el: HTMLElement) => el.querySelector<HTMLElement>(".dw-main")!;
const labels = (el: HTMLElement) => [...el.querySelectorAll<HTMLAnchorElement>(".dw-labels a")].map((a) => a.textContent!.trim());
const rows = (el: HTMLElement) => [...el.querySelectorAll(".dw-index tbody tr td:first-child")].map((td) => td.textContent).sort();
const found = (el: HTMLElement) => [...el.querySelectorAll(".dw-result h3")].map((h) => h.textContent).sort();
/** The select called `name`, by its label or its aria-label. */
const select = (el: HTMLElement, name: string) =>
  [...main(el).querySelectorAll("select")].find((s) => s.getAttribute("aria-label") === name || s.closest("label")?.querySelector("span")?.textContent === name);
const optionsOf = (el: HTMLElement, name: string) => [...(select(el, name)?.options ?? [])].map((o) => o.textContent);
const choose = (el: HTMLElement, name: string, value: string) => {
  const s = select(el, name)!;
  s.value = value;
  s.dispatchEvent(new Event("change", { bubbles: true }));
};
const button = (el: HTMLElement, text: string) => [...main(el).querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

/** An edit of an internal page: refused once this tab has read a page for security alone. */
let minutes = 30;
const edit = async (client: DocsworthClient) => {
  const next = minutes + 1;
  const r = await client.call("propose_edit", { id: "onb-checklist", edits: [{ old: `${minutes} minutes`, new: `${next} minutes` }], reason: "a check of what this tab has read" });
  minutes = next;
  return r;
};
const REFUSED = /this session read pages restricted to @acme\/security/;

describe("labels", () => {
  it("a page's details name the pages it replaces too, each a link: whoever verifies a draft sees what that will do", async () => {
    const { el } = await tab("/p/rb-deploy-prod", "Replaces");
    const row = [...el.querySelectorAll(".dw-rail .dw-facts dt")].find((dt) => dt.textContent === "Replaces")!.nextElementSibling!;
    expect([...row.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["rb-deploy-legacy", "/p/rb-deploy-legacy"]]);
    const other = await tab("/p/rb-rollback-deploy", "Status");
    expect(other.el.querySelector(".dw-rail .dw-facts")!.textContent).not.toContain("Replaces");
  });

  it("links each of a page's labels to the pages that carry it, which the index filters by", async () => {
    const { el } = await tab("/p/rb-deploy-prod", "Applies to");
    const link = [...el.querySelectorAll<HTMLAnchorElement>(".dw-rail .dw-facts a")].find((a) => a.textContent === "service:ledger")!;
    expect(link.getAttribute("href")).toBe("/pages?label=service%3Aledger");
    link.click();
    // A fourth carries it, the Ledger service's own, which is for payments alone.
    await until(() => expect(rows(el)).toEqual(["ADR-0003: Idempotency keys on every write API", "Deploy to production", "Restore a Postgres backup"]));
    expect(at()).toBe("/pages?label=service%3Aledger");
    await until(() => expect(select(el, "Label")?.value).toBe("service:ledger"));
    // Another label, then every one, each in the URL; and Back.
    await until(() => expect(optionsOf(el, "Label")).toEqual(["Any label", "service:ledger", "service:payments"]));
    choose(el, "Label", "service:payments");
    await until(() => expect(at()).toBe("/pages?label=service%3Apayments"));
    await until(() => expect(rows(el)).toContain("Signing keys"));
    back(dated, "/pages?label=service%3Aledger");
    await until(() => expect(select(el, "Label")?.value).toBe("service:ledger"));
    await until(() => expect(rows(el)).toHaveLength(3));
    // What only a team's pages carry waits for a click here too.
    await until(() => expect(button(el, "Show 1 more label")).toBeDefined());
    button(el, "Show 1 more label")!.click();
    await until(() => expect(optionsOf(el, "Label")).toEqual(["Any label", "service:ledger", "service:payments", "service:signing"]));
  });

  it("shows the popular ones on the overview, most pages first, and leaves the tab able to edit until asked for a team's", async () => {
    const { el, client } = await tab("/", "Popular labels");
    expect(labels(el)).toEqual(["service:payments 6", "service:ledger 3"]);
    expect(el.querySelector(".dw-labels a")!.getAttribute("href")).toBe("/pages?label=service%3Apayments");
    await expect(edit(client)).resolves.toBeTruthy();
    button(el, "Show 1 more label")!.click();
    await until(() => expect(labels(el)).toEqual(["service:payments 7", "service:ledger 3", "service:signing 1"]));
    expect(button(el, "Show 1 more label")).toBeUndefined();
    await expect(edit(client)).rejects.toThrow(REFUSED);
    expect(document.body.innerHTML).not.toMatch(HIDDEN);
  });

  it("says of a label only a hidden page carries what it says of one that never was", async () => {
    const shown = async (label: string) => {
      const { el } = await tab(`/pages?label=${label}`, "No page you can see matches");
      await until(() => expect(select(el, "Label")?.options.length).toBe(4));
      return main(el).innerHTML.replaceAll(label, "LABEL");
    };
    expect(await shown("service:float")).toBe(await shown("service:never"));
  });
});

describe("search's filters", () => {
  it("narrows by label, folder and change, all in the URL, which a reload and Back put back", async () => {
    const { el } = await tab("/search?q=deploy", "pages matched");
    await until(() => expect(select(el, "Folder")).toBeDefined());
    expect(optionsOf(el, "Label")).toEqual(["Any label", "service:ledger", "service:payments"]);
    expect(optionsOf(el, "Folder")).toContain("runbooks");
    expect(optionsOf(el, "Changed")).toEqual(["Changed any time", "Past week", "Past month", "Past 3 months", "Past year"]);
    const DECISION = "ADR-0002: Argo Rollouts for deploys";
    expect(found(el)).toContain(DECISION);
    choose(el, "Folder", "runbooks");
    await until(() => expect(found(el)).not.toContain(DECISION));
    expect(found(el)).toContain("Deploy to production");
    choose(el, "Changed", "month");
    await until(() => expect(found(el)).toEqual(["Roll back a deploy"]));
    expect(at()).toBe("/search?q=deploy&folder=runbooks&changed=month");
    choose(el, "Changed", "week");
    await until(() => expect(el.textContent).toContain("No page matched."));

    const again = await tab("/search?q=deploy&label=service%3Aledger&folder=runbooks", "1 page matched");
    expect(found(again.el)).toEqual(["Deploy to production"]);
    await until(() => expect(["Label", "Folder", "Changed"].map((n) => select(again.el, n)?.value)).toEqual(["service:ledger", "runbooks", ""]));
    back(dated, "/search?q=deploy&folder=runbooks&changed=month");
    await until(() => expect(found(again.el)).toEqual(["Roll back a deploy"]));
    expect(["Label", "Folder", "Changed"].map((n) => select(again.el, n)?.value)).toEqual(["", "runbooks", "month"]);
  });

  it("offers internal pages' labels and folders alone, until asked: opening the screen doesn't stop an edit", async () => {
    const { el, client } = await tab("/search", "Results come as you type");
    await until(() => expect(select(el, "Folder")).toBeDefined());
    expect(optionsOf(el, "Folder")).not.toContain("keys");
    expect(main(el).innerHTML).not.toMatch(/signing/i);
    await expect(edit(client)).resolves.toBeTruthy();
    // service:signing, and the folders keys and security.
    button(el, "Show 3 more labels and folders")!.click();
    await until(() => expect(optionsOf(el, "Folder")).toContain("keys"));
    expect(optionsOf(el, "Label")).toContain("service:signing");
    await expect(edit(client)).rejects.toThrow(REFUSED);
    expect(document.body.innerHTML).not.toMatch(HIDDEN);
  });

  it("offers no Changed where git can't date the pages; a link that asks for it says why, and can be cleared", async () => {
    const { el } = await tab("/search?q=deploy", "pages matched", shallow);
    await until(() => expect(select(el, "Folder")).toBeDefined());
    expect(select(el, "Changed")).toBeUndefined();
    const asked = await tab("/search?q=deploy&changed=year", "no change dates: this is a shallow clone", shallow);
    expect(found(asked.el)).toEqual([]);
    choose(asked.el, "Changed", "");
    await until(() => expect(asked.el.textContent).toContain("pages matched"));
    expect(asked.el.textContent).not.toContain("shallow clone");
  });
});
