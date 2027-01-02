import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DocsworthClient, DocsworthError, type HistoryVersion } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { gitAt } from "../../../test/git-fixture.js";
import { copyAcme, page } from "../../../test/helpers.js";
import { png } from "../../../test/image-fixtures.js";
import { App } from "../src/app.js";

// A page's facts and its old versions, against a real `docsworth serve` (local mode) on a copy of
// examples/acme with git history: the byline, what the page links to and what's related to it, a
// version by its URL, and two compared. Where local mode has no answer of a kind (another
// audience's pages, a version withheld), the client gives it.

let origin = "";
let TOKEN = "";
let shas: string[] = [];
const XSS = "<b onmouseover=alert(1)>Bold</b>";
const tour = (body: string, fm: Record<string, unknown> = {}) => page({ id: "guide-tour", title: "The tour", type: "guide", owner_team: "devex", applies_to: ["service:payments"], last_verified: "2026-10-10", ...fm }, `# The tour\n\n${body}\n`);
const plan = (title: string, body: string) => page({ id: "guide-plan", title, type: "guide", owner_team: "devex", last_verified: "2026-10-10" }, body);

beforeAll(async () => {
  const acme = copyAcme();
  const write = (files: Record<string, string | Buffer>) => {
    for (const [p, content] of Object.entries(files)) {
      mkdirSync(dirname(join(acme.root, p)), { recursive: true });
      writeFileSync(join(acme.root, p), content);
    }
  };
  const g = gitAt(acme.root);
  g.commit("2026-06-01", "Import", "Zed");
  write({
    "knowledge/onboarding/tour.md": tour(`First stop: [the stop](stop.md).\n\n[Signing keys](../security/deploy-notes.md)\n\n![The map](tour.assets/map.png)\n\n${XSS.replace(/</g, "\\<")}\n`, { title: "The first tour", last_verified: "2026-07-01" }),
    "knowledge/onboarding/tour.assets/map.png": png(),
    "knowledge/onboarding/stop.md": page({ id: "guide-stop", title: "The stop", type: "guide", owner_team: "devex" }),
    "knowledge/security/deploy-notes.md": page({ id: "sec-deploy-notes", title: "Deploy notes", owner_team: "security", acl: "security" }),
    "knowledge/onboarding/narrowed.md": page({ id: "guide-narrowed", title: "Narrowed", owner_team: "devex", acl: "security" }),
    "knowledge/onboarding/step.md": page({ id: "guide-step", title: "The step", type: "guide", owner_team: "devex" }),
    "knowledge/onboarding/plan.md": plan("The first plan", "# The first plan\n\nSee [the step](step.md).\n"),
  });
  shas.push(g.commit("2026-07-01", "Tour, with the Deploy notes", "Ana Reyes"));
  write({ "knowledge/onboarding/tour.md": tour("First stop: [the stop](stop.md).\n\nSecond stop.\n\nOn to [the end](#the-end).\n\n## The end\n\nHome.\n"), "knowledge/onboarding/narrowed.md": page({ id: "guide-narrowed", title: "Narrowed", owner_team: "devex" }) });
  shas.push(g.commit("2026-08-01", "s", "Bo Lindqvist"));
  rmSync(join(acme.root, "knowledge/onboarding/stop.md"));
  rmSync(join(acme.root, "knowledge/onboarding/step.md"));
  write({
    "knowledge/onboarding/stops/stop.md": page({ id: "guide-stop", title: "The stop", type: "guide", owner_team: "devex" }),
    // Another page took the old path: an old version's link mustn't go there.
    "knowledge/onboarding/stop.md": page({ id: "guide-other-stop", title: "Another stop", type: "guide", owner_team: "devex" }),
    "knowledge/onboarding/tour.md": tour("Third stop: [roll back](../runbooks/rollback-deploy.md), [the map](tour.assets/map.png), [Grafana](https://grafana.example.com/d/1?token=abc).\n"),
    "knowledge/onboarding/plan.md": plan("The plan", "# The plan\n\nNo steps.\n"),
    "knowledge/onboarding/tour.assets/map.png": Buffer.concat([png(), Buffer.from("today")]),
  });
  shas.push(g.commit("2026-09-01", "s", "Cy Okafor"));
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", acme.root, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? "", DOCSWORTH_NO_GH_CLI: "1" },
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
  origin = url.origin;
  TOKEN = url.hash.slice(3);
  return async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.kill("SIGTERM");
    });
    acme.cleanup();
  };
}, 60_000);

let container: HTMLElement;
afterEach(() => {
  render(null, container);
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Each view is a few calls to a server that runs git for them: on a busy machine, more than waitFor's second. */
const waitFor = (check: () => unknown) => vi.waitFor(check, { timeout: 8000 });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);

/** A client on the real server, its calls recorded, with `over` answering some tools itself. */
function clientWith(over: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const client = new DocsworthClient({ url: origin, token: TOKEN });
  const real = client.call.bind(client);
  const calls: [string, Record<string, unknown>][] = [];
  client.call = (async (name: string, args: Record<string, unknown> = {}) => {
    calls.push([name, args]);
    return (name in over ? over[name]!(args) : undefined) ?? real(name, args);
  }) as typeof client.call;
  return { client, calls };
}

async function open(path: string, text: string | RegExp, client = clientWith().client) {
  setURL(path);
  container = document.createElement("div");
  document.body.appendChild(container);
  render(<App client={client} />, container);
  await waitFor(() => expect(container.textContent).toMatch(text));
  return container;
}
const rail = (root: HTMLElement, label: string) => root.querySelector<HTMLElement>(`.dw-rail [aria-label="${label}"]`);
const link = (root: ParentNode, text: string) => [...root.querySelectorAll("a")].find((a) => a.textContent === text);
const byline = (root: HTMLElement) => root.querySelector<HTMLElement>(".dw-byline");

describe("what replaced the page", () => {
  it("is said under a retired page's status, linked, and nowhere on the page in force", async () => {
    const root = await open("/p/rb-deploy-legacy", "Replaced by");
    const said = [...root.querySelectorAll(".dw-page > .dw-note")].find((n) => n.textContent!.startsWith("Replaced by"))!;
    expect(said.textContent).toBe("Replaced by Deploy to production.");
    link(said, "Deploy to production")!.click();
    await waitFor(() => expect(location.pathname).toBe("/p/rb-deploy-prod"));
    await waitFor(() => expect(rail(root, "Details")?.textContent).toContain("Replacesrb-deploy-legacy"));
    expect(root.querySelector(".dw-page")!.textContent).not.toMatch(/Replaced by|Retired\./);
  });

  it("is asked for on a click, where it's another team's", async () => {
    const { client, calls } = clientWith();
    const call = client.call.bind(client);
    client.call = (async (name: string, args: Record<string, unknown> = {}) => {
      const answer = await call<{ replaced_by: unknown }>(name, args);
      return name === "ui_page" && !args.all ? { ...answer, replaced_by: { pages: [], others: 1 } } : answer;
    }) as typeof client.call;
    const root = await open("/p/rb-deploy-legacy", "Another page replaces this one.", client);
    expect(calls.filter(([name]) => name === "ui_page").map(([, args]) => args)).not.toContainEqual(expect.objectContaining({ all: true }));
    [...root.querySelectorAll<HTMLButtonElement>(".dw-page > .dw-note button")].find((b) => b.textContent === "Show it")!.click();
    await waitFor(() => expect(root.textContent).toContain("Replaced by Deploy to production."));
    expect(calls).toContainEqual(["ui_page", { id: "rb-deploy-legacy", all: true }]);
  });
});

describe("the byline", () => {
  it("says when the page changed and by whom, when it was created, who changed it and how long it is, under its verified date", async () => {
    const root = await open("/p/guide-tour", "Third stop");
    await waitFor(() => expect(byline(root)?.textContent).toBe("Changed 2026-09-01 by Cy Okafor\u00B7Created 2026-07-01\u00B73 contributors\u00B77 words, 1 min read"));
    // Above it, and not in it: a change is no verification.
    expect(byline(root)!.previousElementSibling?.className).toBe("dw-meta");
    expect(byline(root)!.previousElementSibling?.textContent).toContain("verified 2026-10-10");
    expect(byline(root)!.textContent).not.toMatch(/verif/i);
    const people = byline(root)!.querySelector("button")!;
    expect(people.getAttribute("aria-expanded")).toBe("false");
    people.click();
    await waitFor(() => expect(byline(root)!.querySelector(".dw-byline-people")?.textContent).toBe("Cy Okafor, Bo Lindqvist, Ana Reyes"));
    expect(root.textContent).not.toContain("Deploy notes");
  });

  it("claims no creation, and no whole count, where the history it can show was cut", async () => {
    const root = await open("/p/guide-narrowed", "Narrowed");
    await waitFor(() => expect(byline(root)?.textContent).toContain("Changed 2026-08-01 by Bo Lindqvist\u00B7at least 1 contributor"));
    expect(byline(root)!.textContent).not.toContain("Created");
  });

  it("says a file changed on disk since, and only the length where there's no history", async () => {
    const answer = { checked: true, changed: { date: "2026-09-01", by: [] }, created: null, people: [], more_people: false, uncommitted: true };
    const root = await open("/p/guide-tour", "Third stop", clientWith({ ui_byline: () => answer }).client);
    await waitFor(() => expect(byline(root)?.textContent).toBe("Changed 2026-09-01, and on disk since\u00B77 words, 1 min read"));
    render(null, container);
    container.remove();
    const none = await open("/p/guide-tour", "Third stop", clientWith({ ui_byline: () => ({ checked: false, why: "no git" }) }).client);
    await waitFor(() => expect(byline(none)?.textContent).toBe("7 words, 1 min read"));
  });

  it("says when an agent wrote the text, in a part of its own, where the last change left it as it was", async () => {
    const answer = { checked: true, changed: { date: "2026-12-20", by: ["Bo"] }, text_by_agent: "2026-12-12", created: "2026-12-01", people: ["Bo"], more_people: false, uncommitted: false };
    const root = await open("/p/guide-tour", "Third stop", clientWith({ ui_byline: () => answer }).client);
    await waitFor(() => expect(byline(root)?.textContent).toBe("Changed 2026-12-20 by Bo\u00B7Text written with an agent, 2026-12-12\u00B7Created 2026-12-01\u00B77 words, 1 min read"));
  });

  it("says that an agent wrote the last change, and in the history each one an agent wrote, a merged one apart from who merged it", async () => {
    const [ana, merge, before] = [shas[2]!, "b".repeat(40), "c".repeat(40)];
    const { client } = clientWith({
      ui_byline: () => ({ checked: true, changed: { date: "2026-09-01", by: ["Ana"], agent: true }, created: null, people: ["Ana"], more_people: false, uncommitted: false }),
      ui_history: ({ at, commit }) =>
        at || commit
          ? undefined
          : { checked: true, commits: [{ sha: ana, date: "2026-09-01", author: "Ana", agent: true }, { sha: merge, date: "2026-08-01", author: "Bo", merged: true, agent: true }, { sha: before, date: "2026-07-01", author: "", agent: true }, { sha: shas[0], date: "2026-07-01", author: "Cy" }], more: false },
    });
    const root = await open("/p/guide-tour", "Third stop", client);
    await waitFor(() => expect(byline(root)?.textContent).toBe("Changed 2026-09-01 by Ana, with an agent\u00B77 words, 1 min read"));
    await waitFor(() => expect(rail(root, "History")?.querySelectorAll("li")).toHaveLength(4));
    expect([...rail(root, "History")!.querySelectorAll("li button")].map((b) => b.textContent)).toEqual([
      `2026-09-01 \u00B7 Ana, with an agent \u00B7 ${ana.slice(0, 7)}`,
      "2026-08-01 \u00B7 merged by Bo, written with an agent \u00B7 bbbbbbb",
      "2026-07-01 \u00B7 with an agent \u00B7 ccccccc",
      `2026-07-01 \u00B7 Cy \u00B7 ${shas[0]!.slice(0, 7)}`,
    ]);
    rail(root, "History")!.querySelector<HTMLButtonElement>("li button")!.click();
    await waitFor(() => expect(root.querySelector(".dw-change header")?.textContent).toContain("2026-09-01 \u00B7 Ana, with an agent"));
    render(null, container);
    container.remove();
    // The version's own page says it too, from its own answer.
    const real = clientWith().client;
    const version = await open(`/p/guide-tour/version/${ana}`, "Third stop", clientWith({ ui_history: (args) => (args.at ? real.call<HistoryVersion>("ui_history", args).then((v) => ({ ...v, commit: { ...v.commit, agent: true } })) : undefined) }).client);
    expect(version.querySelector(".dw-old")!.textContent).toContain("from 2026-09-01 by Cy Okafor, with an agent");
  });
});

describe("the rail's links", () => {
  it("lists what the page links to, its attachments, and what's related to it, with why", async () => {
    const root = await open("/p/guide-tour", "Third stop");
    await waitFor(() => expect(rail(root, "Links to")).not.toBeNull());
    expect([...rail(root, "Links to")!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Roll back a deploy", "grafana.example.com"]);
    // The site is text: its address, query included, is in the page alone.
    expect([...rail(root, "Links to")!.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/p/rb-rollback-deploy"]);
    expect(rail(root, "Attachments")!.textContent).toMatch(/^Attachmentsmap\.png \d+ B$/);
    await waitFor(() => expect(rail(root, "Related")).not.toBeNull());
    expect(rail(root, "Related")!.textContent).toContain("Payments APIshares service:payments");
    expect(rail(root, "Related")!.querySelectorAll("li")).toHaveLength(5);
  });

  it("saves an attachment on a click, and says when it can't", async () => {
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    let broken = false;
    const { client, calls } = clientWith({
      ui_attachment: () => {
        if (broken) throw new Error("gone");
      },
    });
    const root = await open("/p/guide-tour", "Third stop", client);
    await waitFor(() => expect(rail(root, "Attachments")).not.toBeNull());
    rail(root, "Attachments")!.querySelector("button")!.click();
    await waitFor(() => expect(saved).toEqual(["map.png"]));
    expect(calls).toContainEqual(["ui_attachment", { id: "guide-tour", src: "tour.assets/map.png" }]);
    render(null, container);
    container.remove();
    broken = true;
    const again = await open("/p/guide-tour", "Third stop", client);
    await waitFor(() => expect(rail(again, "Attachments")).not.toBeNull());
    rail(again, "Attachments")!.querySelector("button")!.click();
    await waitFor(() => expect(rail(again, "Attachments")!.textContent).toContain("couldn't be loaded"));
  });

  it("only counts another audience's pages until they're asked for", async () => {
    const summary = { id: "x", title: "For security", path: "knowledge/x.md", type: "guide", status: "canonical", owner_team: "security", last_verified: "2026-10-01", due: null, sla_state: "fresh", citable: true };
    const { client, calls } = clientWith({
      ui_links_out: (a) => (a.all ? { pages: [summary], attachments: [], web: [], others: 0 } : { pages: [], attachments: [], web: [], others: 1 }),
      ui_related: (a) => (a.all ? { pages: [{ ...summary, labels: ["a", "b"], links: 2 }], others: 0 } : { pages: [], others: 1 }),
    });
    const root = await open("/p/guide-tour", "Third stop", client);
    for (const [label, tool, text] of [["Links to", "ui_links_out", "For security"], ["Related", "ui_related", "For securityshares a, b, 2 links in common"]] as const) {
      await waitFor(() => expect(rail(root, label)?.querySelector("button")?.textContent).toBe("Show 1 more"));
      expect(calls.filter(([n]) => n === tool)).toEqual([[tool, { id: "guide-tour" }]]);
      rail(root, label)!.querySelector("button")!.click();
      await waitFor(() => expect(rail(root, label)?.querySelector("li")?.textContent).toBe(text));
      expect(calls.filter(([n]) => n === tool)[1]).toEqual([tool, { id: "guide-tour", all: true }]);
    }
  });

  it("draws no section with nothing in it", async () => {
    const { client } = clientWith({ ui_links_out: () => ({ pages: [], attachments: [], web: [], others: 0 }), ui_related: () => ({ pages: [], others: 0 }) });
    const root = await open("/p/guide-tour", "Third stop", client);
    await waitFor(() => expect(rail(root, "History")?.querySelectorAll("li")).toHaveLength(3));
    for (const label of ["Links to", "Attachments", "Related"]) expect(rail(root, label)).toBeNull();
  });
});

describe("an old version", () => {
  it("opens by its URL, marked old, with what it said then, redacted, and none of today's image", async () => {
    const { client, calls } = clientWith();
    const root = await open(`/p/guide-tour/version/${shas[0]}`, "First stop", client);
    const article = root.querySelector<HTMLElement>(".dw-version")!;
    expect(article.querySelector(".dw-old p")?.textContent).toBe(`An old version of this page, from 2026-07-01 by Ana Reyes ${shas[0]!.slice(0, 7)}`);
    expect(article.querySelector("h1")?.textContent).toBe("The first tour");
    expect(article.querySelector(".dw-then")?.textContent).toBe("Then: canonical guide, owned by devex, last verified 2026-07-01");
    expect(link(article, "Back to today's page")?.getAttribute("href")).toBe("/p/guide-tour");
    // The link goes to the page that was there, where it is now, not to the one that took its path.
    expect(link(article, "the stop")?.getAttribute("href")).toBe("/p/guide-stop");
    expect(article.textContent).toContain("[restricted page]");
    expect(root.innerHTML).not.toMatch(/Signing keys|deploy-notes|Deploy notes/);
    expect(article.textContent).toContain(XSS);
    expect(article.querySelector(".dw-prose b")).toBeNull();
    // Today's image isn't drawn as the old one, nor asked for.
    expect(article.querySelector("img")).toBeNull();
    expect(article.textContent).toContain("Its image or file isn't shown");
    expect(calls.some(([n]) => n === "ui_attachment")).toBe(false);
    // Nothing on it says or does what only today's page can.
    for (const s of [".dw-badge", ".dw-page-tools", ".dw-section-edit", ".dw-byline"]) expect(article.querySelector(s)).toBeNull();
    // The sidebar stays at the page.
    await waitFor(() => expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.getAttribute("href")).toBe("/p/guide-tour"));
  });

  it("is a click from the rail, and steps to the older, the newer and today's", async () => {
    const root = await open("/p/guide-tour", "Third stop");
    await waitFor(() => expect(rail(root, "History")?.querySelectorAll("li")).toHaveLength(3));
    const read = rail(root, "History")!.querySelectorAll<HTMLAnchorElement>("a.dw-read")[1]!;
    expect(read.getAttribute("aria-label")).toBe(`Read this version, 2026-08-01 ${shas[1]!.slice(0, 7)}`);
    read.click();
    await waitFor(() => expect(root.querySelector(".dw-version")?.textContent).toContain("Second stop"));
    expect(location.pathname).toBe(`/p/guide-tour/version/${shas[1]}`);
    await waitFor(() => expect([...root.querySelectorAll(".dw-old-nav a")].map((a) => a.textContent)).toEqual(["Back to today's page", "Compare with the newest", "Older", "Newer"]));
    link(root, "Newer")!.click();
    await waitFor(() => expect(root.querySelector(".dw-old")?.textContent).toContain("The newest version in this page's history"));
    expect([...root.querySelectorAll(".dw-old-nav a")].map((a) => a.textContent)).toEqual(["Back to today's page", "Older"]);
    expect(link(root, "the map")).toBeUndefined();
    link(root, "Back to today's page")!.click();
    await waitFor(() => expect(root.querySelector(".dw-page-tools")).not.toBeNull());
    expect(location.pathname).toBe("/p/guide-tour");
  });

  it("scrolls to the heading its URL names, and to one its text links to, in that version alone", async () => {
    const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const scrolled = () => into.mock.contexts.map((el: unknown) => (el as Element).id);
    const root = await open(`/p/guide-tour/version/${shas[1]}#the-end`, "Second stop");
    await waitFor(() => expect(scrolled()).toEqual(["dw-h-the-end"]));
    link(root, "the end")!.click();
    await waitFor(() => expect(scrolled()).toEqual(["dw-h-the-end", "dw-h-the-end"]));
    expect(location.pathname + location.hash).toBe(`/p/guide-tour/version/${shas[1]}#the-end`);
    // A version with no such heading, and today's page: neither takes it.
    link(root, "Older")!.click();
    await waitFor(() => expect(root.querySelector(".dw-version")?.textContent).toContain("The first tour"));
    expect(scrolled()).toHaveLength(2);
    // Back to the first: the version being left is still drawn when its target is set.
    setURL(`/p/guide-tour/version/${shas[1]}#the-end`);
    dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(scrolled()).toHaveLength(3));
    link(root, "Back to today's page")!.click();
    await waitFor(() => expect(root.querySelector(".dw-page-tools")).not.toBeNull());
    expect(scrolled()).toHaveLength(3);
  });

  it("says a commit that isn't in the page's history isn't, with the way back; a malformed one is no page of the app", async () => {
    const root = await open(`/p/guide-tour/version/${"a".repeat(40)}`, "no change");
    expect(link(root, "Back to today's page")?.getAttribute("href")).toBe("/p/guide-tour");
    render(null, container);
    container.remove();
    await open("/p/guide-tour/version/HEAD", "There's no such page in this app.");
  });

  it("says a version isn't shown, whatever the reason, and that a change removed the page", async () => {
    for (const [version, text] of [[{ withheld: true }, "This version isn't shown here."], [{ absent: true }, "This change removed the page"]] as const) {
      const { client } = clientWith({
        ui_history: (a) => (a.at ? { checked: true, commit: { sha: a.at, date: "2026-07-01", author: "" }, version, links: {}, attachments: 0, path: "knowledge/onboarding/tour.md", acl: "internal" } : undefined),
      });
      const root = await open(`/p/guide-tour/version/${shas[0]}`, text, client);
      expect(root.querySelector(".dw-version .dw-prose, .dw-version h1")).toBeNull();
      render(null, container);
      container.remove();
    }
  });
});

describe("a change's length", () => {
  it("is said above its lines, and not of the change that added the page", async () => {
    const root = await open("/p/guide-tour", "Third stop");
    const entry = async (n: number) => {
      await waitFor(() => expect(rail(root, "History")?.querySelectorAll("li button")).toHaveLength(3));
      rail(root, "History")!.querySelectorAll<HTMLButtonElement>("li button")[n]!.click();
      await waitFor(() => expect(root.querySelector(".dw-change h2")?.textContent).toBe(`Change ${shas[2 - n]!.slice(0, 7)}`));
      await waitFor(() => expect(root.querySelector(".dw-change .dw-diff")).not.toBeNull());
      return root.querySelector(".dw-change .dw-diff")!.previousElementSibling!.textContent;
    };
    expect(await entry(1)).toMatch(/^\d+ to \d+ words: \d+ added, \d+ removed\.$/);
    expect(await entry(2)).toBe("The page was added in this change.");
  });
});

describe("two versions compared", () => {
  it("compares any two by the URL, and picks others without a step in Back for each", async () => {
    const root = await open(`/p/guide-tour/compare/${shas[0]}/${shas[2]}`, "Compare versions");
    await waitFor(() => expect(root.querySelector(".dw-diff")).not.toBeNull());
    const lines = (kind: string) => [...root.querySelectorAll(`.dw-diff .dw-${kind}`)].map((s) => s.textContent!.trimEnd());
    expect(lines("del")).toContain("- First stop: [the stop](stop.md).");
    expect(lines("add").join()).toContain("+ Third stop");
    expect(root.querySelector(".dw-change-fields")?.textContent).toContain("The first tour \u2192 The tour");
    expect(root.innerHTML).not.toMatch(/Signing keys|Deploy notes/);
    await waitFor(() => expect(root.querySelector(".dw-change h2")?.textContent).toBe("2026-07-01 to 2026-09-01"));
    // It's the view, not a panel in one: nothing to close.
    expect(root.querySelector(".dw-change button")).toBeNull();
    expect(root.querySelector(".dw-compare .dw-sub")?.textContent).toBe("The tour \u00B7 Back to today's page");
    const [from, to] = [...root.querySelectorAll<HTMLSelectElement>(".dw-compare-pick select")];
    expect([...from!.options].map((o) => o.textContent)).toEqual([2, 1, 0].map((i) => `${["2026-07-01", "2026-08-01", "2026-09-01"][i]} \u00B7 ${["Ana Reyes", "Bo Lindqvist", "Cy Okafor"][i]} \u00B7 ${shas[i]!.slice(0, 7)}`));
    const entries = history.length;
    from!.value = shas[1]!;
    from!.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => expect(lines("del")).toContain("- Second stop."));
    expect(location.pathname).toBe(`/p/guide-tour/compare/${shas[1]}/${shas[2]}`);
    expect(history.length).toBe(entries);
    to!.value = shas[1]!;
    to!.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => expect(root.textContent).toContain("Both are the same version."));
  });

  it("opens from the rail on the newest change", async () => {
    const root = await open("/p/guide-tour", "Third stop");
    await waitFor(() => expect(link(root, "Compare versions")?.getAttribute("href")).toBe(`/p/guide-tour/compare/${shas[1]}/${shas[2]}`));
  });
});

describe("restoring a version", () => {
  const button = (root: HTMLElement, name: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === name);
  const typeIn = (el: HTMLInputElement, value: string) => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const form = (root: HTMLElement) => root.querySelector<HTMLFormElement>("form.dw-restore");
  /** The version's view with its form open. */
  const asked = async (path: string, over: Record<string, (args: Record<string, unknown>) => unknown> = {}) => {
    const c = clientWith(over);
    const root = await open(path, "from 20", c.client);
    await waitFor(() => expect(button(root, "Restore this version…")).toBeTruthy());
    await waitFor(() => expect(button(root, "Restore this version…")!.disabled).toBe(false));
    button(root, "Restore this version…")!.click();
    await waitFor(() => expect(form(root)).not.toBeNull());
    return { ...c, root };
  };

  it("says what comes back and which links would be broken, and asks for no reason, which a folder wouldn't keep; the newest offers none", async () => {
    const { root, calls } = await asked(`/p/guide-plan/version/${shas[0]}`);
    expect(form(root)!.textContent).toContain("text, title and description back to this version, as a draft until someone on its owning team verifies it");
    expect(form(root)!.textContent).toContain("One link in it leads nowhere now");
    expect(form(root)!.querySelector("li code")!.textContent).toBe("step.md");
    expect(form(root)!.querySelector("input")).toBeNull();
    expect(button(root, "Restore it")!.disabled).toBe(false);
    // The keyboard is in the form, and not on its button: a key still held down would press it.
    await waitFor(() => expect(document.activeElement).toBe(form(root)));
    expect(calls.filter(([n]) => n === "ui_restore")).toEqual([]);
    button(root, "Not now")!.click();
    await waitFor(() => expect(form(root)).toBeNull());
    render(null, root);
    root.remove();
    const newest = await open(`/p/guide-plan/version/${shas[2]}`, "from 20", clientWith().client);
    await waitFor(() => expect(newest.textContent).toContain("The newest version in this page's history"));
    await waitFor(() => expect(newest.textContent).toContain("No steps."));
    expect(button(newest, "Restore this version…")).toBeUndefined();
  });

  it("is off, saying why, for a version not shown whole and where writes are off", async () => {
    const root = await open(`/p/guide-tour/version/${shas[0]}`, "from 20", clientWith().client);
    await waitFor(() => expect(root.querySelector(".dw-restore")?.textContent).toContain("it links to pages you can't see, or that aren't there"));
    expect(button(root, "Restore this version…")!.disabled).toBe(true);
    render(null, root);
    root.remove();
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    const off = await open(`/p/guide-plan/version/${shas[0]}`, "from 20", clientWith({ ui_capabilities: async () => ({ ...(await real.call<object>("ui_capabilities")), writes: false, writes_off: "writes are off here" }) }).client);
    await waitFor(() => expect(off.querySelector(".dw-restore")?.textContent).toContain("You can't restore it here: writes are off here."));
    expect(button(off, "Restore this version…")!.disabled).toBe(true);
  });

  it("in GitHub mode links the pull request, and shows a refusal without losing the reason", async () => {
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    let refuse = true;
    const { root, calls } = await asked(`/p/guide-plan/version/${shas[0]}`, {
      ui_capabilities: async () => ({ ...(await real.call<object>("ui_capabilities")), mode: "github" }),
      ui_restore: () => {
        if (refuse) throw new DocsworthError("unavailable", "`guide-plan` changed since you opened this version");
        return { pr_url: "https://github.com/acme/knowledge/pull/7", pr_number: 7, branch: "docsworth/propose/guide-plan-x", also_said_in_others: 2 };
      },
    });
    expect(form(root)!.textContent).toContain("Opens a pull request that puts the page's text");
    expect(button(root, "Propose the restore")!.disabled).toBe(true); // no reason yet
    form(root)!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(calls.filter(([n]) => n === "ui_restore")).toEqual([]);
    typeIn(form(root)!.querySelector("input")!, " The first was right. ");
    await waitFor(() => expect(button(root, "Propose the restore")!.disabled).toBe(false));
    button(root, "Propose the restore")!.click();
    await waitFor(() => expect(root.textContent).toContain("changed since you opened this version"));
    expect(form(root)!.querySelector("input")!.value).toBe(" The first was right. ");
    refuse = false;
    button(root, "Propose the restore")!.click();
    await waitFor(() => expect(root.querySelector<HTMLAnchorElement>('.dw-old [role="status"] a')?.href).toBe("https://github.com/acme/knowledge/pull/7"));
    expect(root.querySelector(".dw-old .dw-also-said")?.textContent).toContain("on 2 other pages");
    expect(calls.filter(([n]) => n === "ui_restore")[1]![1]).toEqual({ id: "guide-plan", at: shas[0], reason: "The first was right.", version: expect.stringMatching(/^[0-9a-f]{40}$/) });
  });

  it("in local mode puts it back in the folder, as a draft", async () => {
    const { root, client } = await asked(`/p/guide-plan/version/${shas[0]}`);
    button(root, "Restore it")!.click();
    await waitFor(() => expect(root.querySelector('.dw-old [role="status"]')?.textContent).toContain("Saved. It's a draft"));
    const now = await client.call<{ title: string; content: string; status: string }>("ui_page", { id: "guide-plan" });
    expect(now).toMatchObject({ title: "The first plan", status: "draft", content: expect.stringContaining("# The first plan") });
    render(null, root);
    root.remove();
    // Nobody committed that, so the newest version is what undoes it, and nothing brings it back.
    const { root: newest } = await asked(`/p/guide-plan/version/${shas[2]}`);
    expect(newest.textContent).toContain("The newest version in this page's history");
    expect(form(newest)!.textContent).toContain("Today's page has changes that aren't committed.");
    expect(form(newest)!.textContent).not.toContain("See what would change");
    await waitFor(() => expect(document.activeElement).toBe(form(newest)));
  });
});
