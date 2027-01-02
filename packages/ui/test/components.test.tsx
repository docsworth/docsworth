import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaleTable } from "../src/components/basics.js";
import { ChangeView } from "../src/components/diff.js";
import { AppendForm, DiscardAction, PrDone, VerifyAction } from "../src/components/forms.js";
import { LinkGraph } from "../src/components/graph.js";
import { MoveFolderForm } from "../src/components/move-folder.js";
import { PageView, plainSnippet, Prose, ResultList } from "../src/components/pages.js";
import { PageRail } from "../src/components/rail.js";
import { type DocsworthClient, DocsworthError } from "../src/client.js";
import type { Target } from "../src/headings.js";
import type { Capabilities, Graph, HistoryFields, MirrorReadResponse, ReadResponse, ReplacedBy, SearchResponse, UiReadResponse, VerifiedSources, WaitingChange } from "../src/types.js";

let root: HTMLElement;
afterEach(() => {
  render(null, root);
  root.remove();
});
function mount(node: preact.ComponentChildren) {
  root = document.createElement("div");
  document.body.appendChild(root);
  render(node, root);
  return root;
}

const PAGE: ReadResponse = {
  id: "rb-deploy-prod",
  title: "Deploy to production",
  path: "knowledge/runbooks/deploy-production.md",
  type: "runbook",
  status: "canonical",
  owner_team: "platform",
  last_verified: "2026-10-15",
  due: "2027-01-13",
  sla_state: "fresh",
  citable: true,
  review_every: "90d",
  acl: "internal",
  supersedes: [],
  applies_to: [],
  flags: [],
  content: "# Deploy to production\n\nSee [the ADR](../decisions/ADR-0002-argo-rollouts.md).\n",
};

const MIRROR: MirrorReadResponse = {
  id: "mirror:confluence:ENG:123",
  title: "Kafka runbook (old wiki)",
  source: "confluence",
  space: "ENG",
  source_url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/123",
  owner_team: "platform",
  last_edited: "2025-03-01",
  acl: "internal",
  citable: false,
  flags: ["mirrored"],
  gate_reason: "mirrored from Confluence: a copy of the old wiki, not a verified page",
  content: "Restart with [the script](./restart.md) or [the old page](/wiki/x).\n",
};

describe("PageView", () => {
  it("shows a repo page's title once, with its meta, and routes its links in the app", () => {
    const el = mount(<PageView page={PAGE} pageIds={new Map([["knowledge/decisions/ADR-0002-argo-rollouts.md", "adr-0002"]])} navigate={() => {}} />);
    expect([...el.querySelectorAll("h1")].map((h) => h.textContent)).toEqual(["Deploy to production"]);
    expect(el.querySelector(".dw-badge")?.textContent).toBe("citable");
    expect(el.querySelector(".dw-prose a")?.getAttribute("href")).toBe("/p/adr-0002");
  });

  it("renders a mirrored page as context: its source, the gate's reason, and no in-app routes", () => {
    const el = mount(<PageView page={MIRROR} pageIds={new Map([["restart.md", "rb-x"]])} navigate={() => {}} />);
    expect(el.querySelector(".dw-badge")?.textContent).toBe("mirrored");
    expect(el.textContent).toContain("Confluence · ENG");
    expect(el.textContent).toContain("a copy of the old wiki");
    const original = [...el.querySelectorAll("a")].find((a) => a.textContent === "the original");
    expect(original?.getAttribute("href")).toBe(MIRROR.source_url);
    expect(original?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(el.querySelectorAll(".dw-prose a")).toHaveLength(0);
    expect(el.querySelector(".dw-prose")?.textContent).toContain("Restart with the script or the old page.");
  });

  it("doesn't link a mirrored page's source unless it is http or https", () => {
    const el = mount(<PageView page={{ ...MIRROR, source_url: "javascript:alert(1)" }} pageIds={new Map()} navigate={() => {}} />);
    expect([...el.querySelectorAll("a")].some((a) => a.textContent === "the original")).toBe(false);
  });

  describe("what replaced it", () => {
    const [ARGO, KEYS] = [{ id: "rb-argo", title: "Deploy with Argo" }, { id: "rb-keys", title: "Rotate the keys" }];
    const RETIRED = { status: "deprecated", citable: false, gate_reason: "status is deprecated" } as const;
    const see = (page: Partial<UiReadResponse>, allReplacements?: () => Promise<ReplacedBy | undefined>) => mount(<PageView page={{ ...PAGE, ...page } as UiReadResponse} pageIds={new Map()} navigate={() => {}} allReplacements={allReplacements} />);
    /** The notices above the page's text. */
    const notices = (el: HTMLElement) => [...el.querySelectorAll(".dw-page > .dw-note")].map((n) => n.textContent);
    const WONT = "Agents won't cite this page: status is deprecated.";

    it("names each page, linked, on a retired page and on one that isn't retired yet", () => {
      const el = see({ ...RETIRED, replaced_by: { pages: [ARGO, KEYS], others: 0 } });
      expect(notices(el)).toEqual([WONT, "Replaced by Deploy with Argo and Rotate the keys."]);
      expect([...el.querySelectorAll(".dw-note a")].map((a) => a.getAttribute("href"))).toEqual(["/p/rb-argo", "/p/rb-keys"]);
      expect(notices(see({ replaced_by: { pages: [ARGO], others: 0 } }))).toEqual(["Replaced by Deploy with Argo. This page isn't retired yet."]);
    });

    it("says that a retired page has none, and nothing of a page in force or for a server that doesn't say", () => {
      const none = { pages: [], others: 0 };
      expect(notices(see({ ...RETIRED, replaced_by: none }))).toEqual([WONT, "Retired. No page you can see says that it replaces this one."]);
      expect(notices(see({ replaced_by: none }))).toEqual([]);
      expect(notices(see(RETIRED))).toEqual([WONT]);
    });

    it("counts another team's, and names it on a click, or says why it can't", async () => {
      const answers = [Promise.reject(new DocsworthError("forbidden", "Not now.")), Promise.resolve({ pages: [ARGO], others: 0 })];
      const el = see({ ...RETIRED, replaced_by: { pages: [], others: 1 } }, () => answers.shift()!);
      expect(notices(el)[1]).toBe("Another page replaces this one. Only some teams can see it, or a page it names. Show it");
      const show = () => el.querySelector<HTMLButtonElement>(".dw-note button")!.click();
      show();
      await vi.waitFor(() => expect(el.querySelector("[role=alert]")?.textContent).toBe("Not now."));
      show();
      await vi.waitFor(() => expect(notices(el)[1]).toBe("Replaced by Deploy with Argo."));
    });
  });

  // The title line was dropped by a regex that backtracked cubically on a run of spaces: 4 s at
  // 2,000 spaces, 51 s at 4,000, in every viewer's tab. Held against prose of the same size.
  it("drops the title line in linear time: a first line of 2,000 spaces", { timeout: 120_000 }, () => {
    // The best of up to three mounts of each, taken in turns (hostile, benign, hostile, …), so a
    // stretch of load falls on both; the rounds stop once both have had one under 50 ms.
    const best = (...contents: [string, string]): [number, number] => {
      const ms: [number, number] = [Infinity, Infinity];
      for (let i = 0; i < 3 && Math.max(...ms) >= 50; i++) {
        for (const k of [0, 1] as const) {
          const t0 = performance.now();
          mount(<PageView page={{ ...PAGE, title: "a", content: contents[k] }} pageIds={new Map()} navigate={() => {}} />);
          ms[k] = Math.min(ms[k], performance.now() - t0);
          render(null, root);
          root.remove();
        }
      }
      mount(null);
      return ms;
    };
    const line = `# a${" ".repeat(2000)}b\n\nText.\n`;
    const [hostile, benign] = best(line, `${"word ".repeat(line.length / 5)}\n`);
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  });
});

describe("LinkGraph", () => {
  /** A graph like a big repo's 150 most-linked pages: sparse, with many pages linking none of the others. */
  function sparse(n: number, links: number): Graph {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const nodes = Array.from({ length: n }, (_, i) => ({ id: `p${i}`, title: `Page ${i}`, path: `knowledge/p${i}.md`, type: "runbook" as const, status: "canonical" as const, owner_team: ["data", "web", "sre"][i % 3]!, last_verified: "2026-10-01", due: null, sla_state: "fresh" as const, citable: true, has_restricted_links: false }));
    const edges = Array.from({ length: links }, () => ({ from: `p${Math.floor(rand() * n)}`, to: `p${Math.floor(rand() * n)}` })).filter((e) => e.from !== e.to);
    return { nodes, edges };
  }
  /** Nodes the layout couldn't fit, left on the frame's edge. */
  function pinned(el: HTMLElement) {
    const svg = el.querySelector("svg")!;
    const [, , w, h] = svg.getAttribute("viewBox")!.split(" ").map(Number);
    return [...svg.querySelectorAll("circle[data-id]")].filter((c) => {
      const x = Number(c.getAttribute("cx"));
      const y = Number(c.getAttribute("cy"));
      return x <= 16 || y <= 16 || x >= w! - 16 || y >= h! - 16;
    }).length;
  }

  it("fits 150 sparsely linked pages inside its frame (115 of them were pinned to its edges)", () => {
    const el = mount(<LinkGraph graph={sparse(150, 80)} navigate={() => {}} />);
    expect(el.querySelectorAll("circle[data-id]")).toHaveLength(150);
    expect(pinned(el)).toBeLessThanOrEqual(15);
  });

  it("keeps a small repo's graph in a 1000 by 560 frame, with nothing on its edges", () => {
    const el = mount(<LinkGraph graph={sparse(21, 34)} navigate={() => {}} />);
    expect(el.querySelector("svg")!.getAttribute("viewBox")).toBe("0 0 1000 560");
    expect(pinned(el)).toBe(0);
  });
});

describe("ResultList", () => {
  const hit = (snippet: string): SearchResponse["results"][number] =>
    ({ id: "p", title: "P", type: "runbook", owner_team: "platform", status: "canonical", last_verified: "2026-10-01", sla_state: "fresh", citable: true, snippet, score: 1 }) as SearchResponse["results"][number];
  const shown = (response: SearchResponse) => mount(<ResultList response={response} navigate={() => {}} />).querySelector(".dw-result p")?.textContent;

  it("shows a text snippet as the server cut it, and cleans a markdown one", () => {
    // Text: already what a reader sees; underscores and stars are the page's own.
    expect(shown({ results: [hit("Set memory_enabled for *.md files")], excluded: [], snippets: "text" })).toBe("Set memory_enabled for *.md files");
    // Markdown, from a serve that doesn't cut text snippets yet: cleaned as before.
    expect(shown({ results: [hit("Set **memory** in `config.yaml`")], excluded: [] })).toBe("Set memory in config.yaml");
  });
});

describe("plainSnippet", () => {
  // The server cuts a snippet from the page's markdown at 240 characters, wherever that
  // falls; these two were cut mid-link on the example repo's search for "deploy".
  it("shows a link cut off at the snippet's end as its text", () => {
    expect(plainSnippet("…balance. Runbooks - Deploy to production - [Scale the Kubernetes cluster](runbooks/scale-k8s-c…")).toBe(
      "…balance. Runbooks - Deploy to production - Scale the Kubernetes cluster…",
    );
    expect(plainSnippet("…Read first - Payments API - ADR-0001 and [ADR-0003](../decisions/ADR-0003-ide…")).toBe("…Read first - Payments API - ADR-0001 and ADR-0003…");
    expect(plainSnippet("…see [Scale the Kube…")).toBe("…see Scale the Kube…");
    expect(plainSnippet("…see ![the diagram](img/arch.pn…")).toBe("…see the diagram…");
  });

  it("shows a link cut off at the snippet's start as the text that's left", () => {
    expect(plainSnippet("…Kubernetes cluster](runbooks/scale-k8s-cluster.md) when load grows")).toBe("…Kubernetes cluster when load grows");
  });

  it("leaves whole links, and brackets that aren't links, as they were", () => {
    expect(plainSnippet("Use [the runbook](a.md) and [b](c.md).")).toBe("Use the runbook and b.");
    expect(plainSnippet("Arrays like a[0] (zero-based) and [draft] notes")).toBe("Arrays like a[0] (zero-based) and [draft] notes");
  });

  it("changes nothing at an end the server didn't cut (it marks each cut with …)", () => {
    expect(plainSnippet("Call handler](argument) now")).toBe("Call handler](argument) now");
    expect(plainSnippet("Use [draft](unfinished")).toBe("Use [draft](unfinished");
    expect(plainSnippet("Index array[0")).toBe("Index array[0");
    expect(plainSnippet("Notes in [draft")).toBe("Notes in [draft");
    // Cut, but inside an index, not a link: a bracket right after a word isn't a link's.
    expect(plainSnippet("…index array[0…")).toBe("…index array[0…");
  });
});

describe("VerifyAction", () => {
  const caps: Capabilities = { mode: "github", login: "alice", org: "acme", repo: "acme/knowledge", writes: true, write_tools: ["verify"], teams: [], pro: [] };
  const pr = { pr_url: "https://github.com/acme/knowledge/pull/9", pr_number: 9, branch: "docsworth/verify/rb-deploy-prod-x" };

  const recorded = { id: "rb-deploy-prod", last_verified: "2026-11-02", recorded: { branch: "docsworth/verifications", commit: "a".repeat(40), url: `https://github.com/acme/knowledge/blob/${"a".repeat(40)}/pages/rb-deploy-prod.json` } };

  it("asks the owner to confirm a canonical page is still true, then records it, with no PR", async () => {
    const onVerify = vi.fn(async () => recorded);
    const root = mount(<VerifyAction caps={caps} page={PAGE} onVerify={onVerify} />);
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Confirm that “Deploy to production” is still true as it stands."));
    expect(root.textContent).toContain("no PR");
    expect(root.textContent).not.toContain("Open the verify PR");
    expect(onVerify).not.toHaveBeenCalled();
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Record that it's still true")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Verified today"));
    const link = root.querySelector<HTMLAnchorElement>(`a[href='${recorded.recorded.url}']`)!;
    expect([link.textContent, link.getAttribute("rel")]).toEqual(["the record", "noopener noreferrer"]);
    expect(root.textContent).not.toContain("PR #");
    expect(onVerify).toHaveBeenCalledOnce();
  });

  it("shows why a verify was refused, the page changed since it was opened, and says nothing was verified", async () => {
    const why = "`rb-deploy-prod` changed since you opened it; reload it and read the change before verifying";
    const onVerified = vi.fn(async () => true);
    const root = mount(<VerifyAction caps={caps} page={PAGE} onVerify={async () => Promise.reject(new DocsworthError("unavailable", why))} onVerified={onVerified} />);
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("If someone changed it since you opened it, you'll be asked to read it again first."));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Record that it's still true")!.click();
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toBe(why));
    expect(root.textContent).not.toContain("Verified today");
    expect(onVerified).not.toHaveBeenCalled();
  });

  it("says what it found of the page's sources: no PR holds the pins it moved (Codex, branch review)", async () => {
    const compare = "https://github.com/acme/infra/compare/aaa..bbb";
    const sources: VerifiedSources = {
      repinned: [
        { repo: "acme/infra", path: "docs/scale.md", from: "a".repeat(40), to: "b".repeat(40), change: { state: "changed", compare_url: compare } },
        { repo: "acme/infra", path: "docs/same.md", from: "a".repeat(40), to: "b".repeat(40), change: { state: "unchanged" } },
        { repo: "acme/infra", path: "docs/dark.md", from: "a".repeat(40), to: "b".repeat(40), change: { state: "unchecked", reason: "GitHub didn't answer" } },
      ],
      left: [{ repo: "acme/infra", path: "docs/gone.md", reason: "the file is gone from the default branch" }, { reason: "it's in the knowledge repository's pages folder" }],
    };
    const root = mount(<VerifyAction caps={caps} page={PAGE} onVerify={async () => ({ ...recorded, sources })} />);
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Record that it's still true"));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Record that it's still true")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Verified today"));
    const link = root.querySelector<HTMLAnchorElement>(`a[href='${compare}']`)!;
    expect([link.textContent, link.getAttribute("rel")]).toEqual(["the change", "noopener noreferrer"]);
    expect(root.textContent).toContain("docs/scale.md in acme/infra changed since the version the page named");
    expect(root.textContent).toContain("docs/dark.md in acme/infra: whether it changed couldn't be read (GitHub didn't answer)");
    expect(root.textContent).toContain("Left the pin of docs/gone.md in acme/infra: the file is gone from the default branch.");
    expect(root.textContent).toContain("Left a source's pin: it's in the knowledge repository's pages folder.");
    expect(root.textContent).not.toContain("docs/same.md");
  });

  it("links no change whose address isn't GitHub's https", async () => {
    const sources: VerifiedSources = { repinned: [{ repo: "acme/infra", path: "a.md", from: "a".repeat(40), to: "b".repeat(40), change: { state: "changed", compare_url: "javascript:alert(1)" } }], left: [] };
    const root = mount(<VerifyAction caps={caps} page={PAGE} onVerify={async () => ({ ...recorded, sources })} />);
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Record that it's still true"));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Record that it's still true")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Verified today"));
    expect(root.querySelector("a[href^='javascript']")).toBeNull();
    expect(root.textContent).toContain("a.md in acme/infra changed since the version the page named");
  });

  it("asks the owner to confirm a draft is still true, then opens the verify PR", async () => {
    const onVerify = vi.fn(async () => pr);
    const root = mount(<VerifyAction caps={caps} page={{ ...PAGE, status: "draft" }} onVerify={onVerify} />);
    const verify = [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!;
    verify.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Confirm that “Deploy to production” is still true as it stands."));
    expect(onVerify).not.toHaveBeenCalled();
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the verify PR")!.click();
    await vi.waitFor(() => expect(root.querySelector("a[href='https://github.com/acme/knowledge/pull/9']")?.textContent).toBe("PR #9"));
    expect(onVerify).toHaveBeenCalledOnce();
  });

  it("in local mode, asks the person to confirm the page as they see it, then says it's canonical, with no PR or record", async () => {
    const local: Capabilities = { ...caps, mode: "local", login: "Luke", repo: null };
    const applied = { applied: true as const, id: "rb-deploy-prod", path: "knowledge/runbooks/deploy-production.md", status: "canonical", history: null, last_verified: "2026-11-02" };
    const onVerify = vi.fn(async () => applied);
    const root = mount(<VerifyAction caps={local} page={{ ...PAGE, status: "draft" }} onVerify={onVerify} />);
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Confirm that “Deploy to production” is still true, as you see it here."));
    expect(root.textContent).not.toMatch(/PR|record/);
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify it")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Verified: “Deploy to production” is canonical, reviewed today."));
    expect(root.querySelector("a")).toBeNull();
    expect(onVerify).toHaveBeenCalledOnce();
  });

  // The page view shows the page as it is after a record or a local write (onVerified); the result
  // asks for a reload only when it couldn't, and a PR, which changes nothing until it merges, asks
  // for nothing.
  describe("showing the page again after a verify (onVerified)", () => {
    const click = (root: HTMLElement, label: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

    it("says it's renewed at once, asks for the page again, and asks for no reload", async () => {
      let shown!: (ok: boolean) => void;
      const onVerified = vi.fn(() => new Promise<boolean>((r) => (shown = r)));
      const root = mount(<VerifyAction caps={caps} page={PAGE} onVerify={async () => recorded} onVerified={onVerified} />);
      click(root, "Verify (still true)");
      await vi.waitFor(() => expect(root.textContent).toContain("Record that it's still true"));
      click(root, "Record that it's still true");
      // The result shows while the page is asked for again, without waiting on it.
      await vi.waitFor(() => expect(root.textContent).toContain("the page's review date is renewed."));
      await vi.waitFor(() => expect(onVerified).toHaveBeenCalledOnce());
      expect(root.textContent).not.toContain("Reload");
      shown(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(root.textContent).toContain("the page's review date is renewed.");
      expect(root.textContent).not.toContain("Reload");
    });

    it("asks for a reload when the page couldn't be shown again: refused, or failed", async () => {
      for (const onVerified of [async () => false, async () => Promise.reject(new Error("offline"))]) {
        const root = mount(<VerifyAction caps={caps} page={PAGE} onVerify={async () => recorded} onVerified={onVerified} />);
        click(root, "Verify (still true)");
        await vi.waitFor(() => expect(root.textContent).toContain("Record that it's still true"));
        click(root, "Record that it's still true");
        await vi.waitFor(() => expect(root.textContent).toContain("Reload the page to see its new date."));
        expect(root.textContent).not.toContain("offline");
      }
    });

    it("in local mode, shows the page again after the write, and asks for no reload", async () => {
      const local: Capabilities = { ...caps, mode: "local", login: "Luke", repo: null };
      const applied = { applied: true as const, id: "rb-deploy-prod", path: "knowledge/runbooks/deploy-production.md", status: "canonical", history: null, last_verified: "2026-11-02" };
      const onVerified = vi.fn(async () => true);
      const root = mount(<VerifyAction caps={local} page={{ ...PAGE, status: "draft" }} onVerify={async () => applied} onVerified={onVerified} />);
      click(root, "Verify (still true)");
      await vi.waitFor(() => expect(root.textContent).toContain("Verify it"));
      click(root, "Verify it");
      await vi.waitFor(() => expect(onVerified).toHaveBeenCalledOnce());
      expect(root.textContent).toContain("Verified: “Deploy to production” is canonical, reviewed today.");
      expect(root.textContent).not.toContain("Reload");
    });

    it("with no host to show the page again, asks for a reload: a record, and a local write", async () => {
      const local: Capabilities = { ...caps, mode: "local", login: "Luke", repo: null };
      const applied = { applied: true as const, id: "rb-deploy-prod", path: "knowledge/runbooks/deploy-production.md", status: "canonical", history: null, last_verified: "2026-11-02" };
      const recordedRoot = mount(<VerifyAction caps={caps} page={PAGE} onVerify={async () => recorded} />);
      click(recordedRoot, "Verify (still true)");
      await vi.waitFor(() => expect(recordedRoot.textContent).toContain("Record that it's still true"));
      click(recordedRoot, "Record that it's still true");
      await vi.waitFor(() => expect(recordedRoot.textContent).toContain("Reload the page to see its new date."));
      const localRoot = mount(<VerifyAction caps={local} page={{ ...PAGE, status: "draft" }} onVerify={async () => applied} />);
      click(localRoot, "Verify (still true)");
      await vi.waitFor(() => expect(localRoot.textContent).toContain("Verify it"));
      click(localRoot, "Verify it");
      await vi.waitFor(() => expect(localRoot.textContent).toContain("Verified: “Deploy to production” is canonical, reviewed today. Reload the page to see it."));
    });

    it("doesn't ask for the page again after a PR, which changes nothing until it merges", async () => {
      const onVerified = vi.fn(async () => true);
      const root = mount(<VerifyAction caps={caps} page={{ ...PAGE, status: "draft" }} onVerify={async () => pr} onVerified={onVerified} />);
      click(root, "Verify (still true)");
      await vi.waitFor(() => expect(root.textContent).toContain("Open the verify PR"));
      click(root, "Open the verify PR");
      await vi.waitFor(() => expect(root.querySelector("a[href='https://github.com/acme/knowledge/pull/9']")?.textContent).toBe("PR #9"));
      expect(onVerified).not.toHaveBeenCalled();
    });
  });

  it("is off, with the reason, when this server can't verify", () => {
    const onVerify = vi.fn();
    const root = mount(<VerifyAction caps={{ ...caps, writes: false, write_tools: [], writes_off: "writes need github.repo in .knowledge/config.yaml and a GitHub token" }} page={PAGE} onVerify={onVerify} />);
    expect([...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!.disabled).toBe(true);
    expect(root.textContent).toContain("Verifying is off here: writes need github.repo in .knowledge/config.yaml and a GitHub token.");
  });
});

describe("AppendForm", () => {
  it.each([["github", "Propose the addition"], ["local", "Add it"]] as const)("asks why only where a pull request says it: %s", async (mode, name) => {
    const submit = vi.fn(async () => ({ pr_url: "https://github.com/acme/knowledge/pull/7", pr_number: 7, branch: "b" }));
    const root = mount(<AppendForm caps={{ mode, writes: true, write_tools: ["propose_edit"] } as unknown as Capabilities} pageTitle="Deploy" onSubmit={submit} />);
    const add = [...root.querySelectorAll("button")].find((b) => b.textContent === name)!;
    root.querySelector("textarea")!.value = "Seen again.";
    root.querySelector("textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
    const why = root.querySelector("input");
    if (mode === "github") {
      await new Promise((r) => setTimeout(r, 20));
      expect(add.disabled).toBe(true);
      why!.value = "INC-412";
      why!.dispatchEvent(new Event("input", { bubbles: true }));
    } else expect(why).toBeNull();
    await vi.waitFor(() => expect(add.disabled).toBe(false));
    add.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("Seen again.", mode === "github" ? "INC-412" : expect.stringMatching(/\S/)));
  });
});

describe("MoveFolderForm", () => {
  it("starts from the folder's path as it's to be given: in full for one with the knowledge root's own name", () => {
    const caps = { mode: "local", writes: true, write_tools: ["ui_move_folder"], knowledge_root: "knowledge" } as unknown as Capabilities;
    const at = (path: string) => {
      const root = mount(<MoveFolderForm client={{} as DocsworthClient} caps={caps} path={path} navigate={vi.fn()} onClose={vi.fn()} />);
      return [root.querySelector("input")!.value, root.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled];
    };
    expect([at("runbooks"), at("knowledge/old")]).toEqual([["runbooks", true], ["knowledge/knowledge/old", true]]);
  });
});

describe("PrDone", () => {
  it("says a folder's write is saved, a draft until the owning team verifies it, with no link", () => {
    const root = mount(<PrDone result={{ applied: true, id: "rb-x", path: "knowledge/runbooks/x.md", status: "draft", history: "b".repeat(40) }} what="Proposed" team="platform" />);
    expect(root.textContent).toBe("Saved. It's a draft, which agents don't cite, until someone on platform verifies it.");
    expect(root.querySelector("a")).toBeNull();
    const moved = mount(<PrDone result={{ applied: true, id: "rb-x", path: "knowledge/b/x.md", status: "canonical", history: null, moved: { from: "knowledge/a/x.md", to: "knowledge/b/x.md" } }} what="Proposed" />);
    expect(moved.textContent).toBe("Saved, moving the page to knowledge/b/x.md.");
  });

  it("names the PR a write opened, as before", () => {
    const root = mount(<PrDone result={{ pr_url: "https://github.com/acme/knowledge/pull/3", pr_number: 3, branch: "docsworth/propose/x" }} what="Proposed" />);
    expect(root.textContent).toBe("Proposed: PR #3. Its owners review it there; nothing changes until they merge it.");
  });
});

describe("PageRail: Details", () => {
  // The rail's own sections ask the server; these tests read Details, which asks nothing.
  const client = { call: () => new Promise(() => {}) } as unknown as DocsworthClient;
  const page: UiReadResponse = { ...PAGE, description: null };
  const details = (el: HTMLElement) => el.querySelector<HTMLElement>('.dw-rail [aria-label="Details"]')!;

  it("names the file, the review cadence and the next review date", () => {
    const root = mount(<PageRail client={client} page={page} caps={null} headings={[]} active={null} navigate={() => {}} onOpenChange={() => {}} open={null} onOpenSource={() => {}} sources={{ data: null, loading: false }} openSource={null} loadAttachment={async () => null} />);
    expect(details(root).textContent).toContain("Fileknowledge/runbooks/deploy-production.md");
    expect(details(root).textContent).toContain("every 90d, due 2027-01-13");
    expect(details(root).querySelector("a[target]")).toBeNull();
  });

  it("links the file on GitHub when there's a repository, each part of its path encoded", () => {
    const caps: Capabilities = { mode: "github", login: "alice", org: "acme", repo: "acme/knowledge", writes: true, write_tools: [], teams: [], pro: [] };
    const root = mount(<PageRail client={client} page={{ ...page, path: "knowledge/run books/a#b?.md" }} caps={caps} headings={[]} active={null} navigate={() => {}} onOpenChange={() => {}} open={null} onOpenSource={() => {}} sources={{ data: null, loading: false }} openSource={null} loadAttachment={async () => null} />);
    const a = details(root).querySelector<HTMLAnchorElement>("a[target]")!;
    expect(a.textContent).toBe("on GitHub");
    expect(a.getAttribute("href")).toBe("https://github.com/acme/knowledge/blob/HEAD/knowledge/run%20books/a%23b%3F.md");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

describe("Prose: links within the page, and the heading a navigation scrolls to", () => {
  const MD = "## Setup\n\ntext\n\n## Top\n\n[to setup](#setup) [missing](#missing) [top](#) [page](x.md)\n";
  // `x.md` is page `x`, so its link is `/p/x`.
  const PAGES = new Map([["x.md", "x"]]);
  let into: ReturnType<typeof vi.spyOn>;
  let top: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    top = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  /** The ids of the elements scrolled into view, in order. */
  const scrolled = () => into.mock.contexts.map((el: unknown) => (el as Element).id);
  /** Clicks the link reading `text`; whether the app took the click (the browser's own default is stopped either way). */
  function click(root: HTMLElement, text: string, init: MouseEventInit = {}): boolean {
    const a = [...root.querySelectorAll("a")].find((x) => x.textContent === text)!;
    let taken = false;
    const see = (e: Event) => ((taken = e.defaultPrevented), e.preventDefault());
    document.addEventListener("click", see, { once: true });
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }));
    return taken;
  }
  const at = (fragment: string, over: Partial<Target> = {}): Target => ({ page: "p", fragment, key: 1, ...over });

  it("hosted: hands a link within the page to the host, and scrolls nothing itself", () => {
    const navigate = vi.fn();
    const root = mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={navigate} target={null} />);
    expect([click(root, "to setup"), click(root, "missing"), click(root, "top"), click(root, "page")]).toEqual([true, true, true, true]);
    expect(navigate.mock.calls).toEqual([["#setup"], ["#missing"], ["#"], ["/p/x"]]);
    expect([into.mock.calls.length, top.mock.calls.length]).toEqual([0, 0]);
  });

  it("standalone (an edit or capture preview): scrolls within itself, and navigates nowhere", () => {
    const navigate = vi.fn();
    const root = mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={navigate} />);
    expect(click(root, "to setup")).toBe(true);
    expect(scrolled()).toEqual(["dw-h-setup"]);
    expect(document.activeElement?.id).toBe("dw-h-setup");
    // Its top, not the page's: an edit preview scrolls by itself.
    expect(click(root, "top")).toBe(true);
    expect(into.mock.contexts.at(-1)).toBe(root.querySelector(".dw-prose"));
    expect([top.mock.calls.length, navigate.mock.calls.length]).toEqual([0, 0]);
  });

  it.each([
    ["whose page overflows it", 1000, "auto", "16px", 273],
    ["whose page fits, which needs no scroll at all", 300, "auto", "16px", 273],
    ["(`overflow-y: scroll`), to a heading with no scroll margin", 1000, "scroll", "", 289],
  ])("standalone, in a box that scrolls by itself %s: scrolls only the box, never the page", (_what, height, overflow, margin, to) => {
    const root = mount(
      <div class="box" style={`overflow-y: ${overflow}`}>
        <Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} />
      </div>,
    );
    const box = root.querySelector<HTMLElement>(".box")!;
    const heading = root.querySelector<HTMLElement>("#dw-h-setup")!;
    if (margin) heading.style.scrollMarginTop = margin;
    // happy-dom lays nothing out: the box (a 1 px border, 300 px tall) at 100, the heading at 340.
    let scrollTop = 50;
    const set: number[] = [];
    Object.defineProperties(box, {
      scrollHeight: { value: height },
      clientHeight: { value: 300 },
      clientTop: { value: 1 },
      scrollTop: { get: () => scrollTop, set: (v: number) => void set.push((scrollTop = v)) },
    });
    box.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    heading.getBoundingClientRect = () => ({ top: 340 }) as DOMRect;
    expect(click(root, "to setup")).toBe(true);
    expect(click(root, "top")).toBe(true);
    // 50 + (340 - 100) - 1 - the margin: the heading that far inside the box's border. A browser clamps it.
    expect(set).toEqual([to, 0]);
    expect(document.activeElement?.id).toBe("dw-h-setup");
    expect([into.mock.calls.length, top.mock.calls.length]).toEqual([0, 0]);
  });

  it.each<[string, MouseEventInit]>([
    ["meta", { metaKey: true }],
    ["ctrl", { ctrlKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["middle button", { button: 1 }],
  ])("leaves a %s click to the browser", (_what, init) => {
    const navigate = vi.fn();
    for (const target of [null, undefined]) {
      const root = mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={navigate} target={target} />);
      expect([click(root, "to setup", init), click(root, "page", init)]).toEqual([false, false]);
      render(null, root);
      root.remove();
    }
    mount(null);
    expect([navigate.mock.calls.length, into.mock.calls.length]).toEqual([0, 0]);
  });

  it("scrolls to a target made by a click on the page, moves focus there, and says it's done", () => {
    const settled = vi.fn();
    mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={at("setup", { key: 7, focus: true })} onTargetSettled={settled} />);
    expect(scrolled()).toEqual(["dw-h-setup"]);
    expect(document.activeElement?.id).toBe("dw-h-setup");
    expect(settled.mock.calls).toEqual([[7]]);
  });

  it("scrolls to another page's target without moving focus", () => {
    mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={at("setup")} />);
    expect(scrolled()).toEqual(["dw-h-setup"]);
    expect(document.activeElement?.id).not.toBe("dw-h-setup");
  });

  it("settles a fragment no heading has without scrolling", () => {
    const settled = vi.fn();
    mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={at("missing")} onTargetSettled={settled} />);
    expect([into.mock.calls.length, top.mock.calls.length, settled.mock.calls]).toEqual([0, 0, [[1]]]);
  });

  it("goes to the top for `#`, though a heading is `top`; for `#TOP`, as no heading is; and to `## Top` for `#top`", () => {
    for (const [fragment, heading, up] of [["", [], 1], ["TOP", [], 1], ["top", ["dw-h-top"], 0]] as const) {
      into.mockClear();
      top.mockClear();
      const root = mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={at(fragment)} />);
      expect([scrolled(), top.mock.calls], fragment).toEqual([heading, up ? [[0, 0]] : []]);
      render(null, root);
      root.remove();
    }
    mount(null);
  });

  describe("a heading in collapsible sections", () => {
    const FOLDED = "[in](#in)\n\n<details>\n<summary>A</summary>\n\n<details>\n<summary>B</summary>\n\n## In\n\n</details>\n\n</details>\n\n<details>\n<summary>C</summary>\n\nx\n\n</details>\n";
    const open = (root: HTMLElement) => [...root.querySelectorAll("details")].map((d) => d.open);

    it("opens the sections around it before scrolling there, and no other", () => {
      let atScroll: boolean[] = [];
      into.mockImplementation(function (this: Element) {
        atScroll = open(this.closest<HTMLElement>(".dw-prose")!);
      });
      const root = mount(<Prose markdown={FOLDED} pagePath="" pageIds={PAGES} navigate={() => {}} target={null} />);
      expect(open(root)).toEqual([false, false, false]);
      render(<Prose markdown={FOLDED} pagePath="" pageIds={PAGES} navigate={() => {}} target={at("in")} />, root);
      expect([scrolled(), atScroll, open(root)]).toEqual([["dw-h-in"], [true, true, false], [true, true, false]]);
    });

    it("leaves them as they are for a target it doesn't have", () => {
      const root = mount(<Prose markdown={FOLDED} pagePath="" pageIds={PAGES} navigate={() => {}} target={at("missing")} />);
      expect(open(root)).toEqual([false, false, false]);
    });

    it("shows every section open in a preview, so typing in one doesn't close it", () => {
      const root = mount(<Prose markdown={FOLDED} pagePath="" pageIds={PAGES} navigate={() => {}} />);
      expect(open(root)).toEqual([true, true, true]);
      render(<Prose markdown={`${FOLDED}\nmore`} pagePath="" pageIds={PAGES} navigate={() => {}} />, root);
      expect(open(root)).toEqual([true, true, true]);
    });
  });

  it("scrolls once for a target, however often it renders, and not at all without one", () => {
    const target = at("setup");
    const root = mount(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={target} />);
    render(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={target} />, root);
    render(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={null} />, root);
    render(null, root);
    render(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={null} />, root);
    expect(scrolled()).toEqual(["dw-h-setup"]);
    render(<Prose markdown={MD} pagePath="" pageIds={PAGES} navigate={() => {}} target={at("setup", { key: 2 })} />, root);
    expect(scrolled()).toEqual(["dw-h-setup", "dw-h-setup"]);
  });

  it("scrolls only within itself: two of them with the same heading", () => {
    const root = mount(
      <>
        <div class="one">
          <Prose markdown="## Setup" pagePath="" pageIds={PAGES} navigate={() => {}} target={null} />
        </div>
        <div class="two">
          <Prose markdown="## Setup" pagePath="" pageIds={PAGES} navigate={() => {}} target={at("setup")} />
        </div>
      </>,
    );
    // toBe: toEqual takes two headings of the same markup for equal.
    expect(into.mock.contexts).toHaveLength(1);
    expect(into.mock.contexts[0]).toBe(root.querySelector(".two h2"));
  });

  it("adds hash links only when asked", () => {
    expect(mount(<Prose markdown="## Setup" pagePath="" pageIds={PAGES} navigate={() => {}} />).querySelector("a.dw-hash-link")).toBeNull();
    render(null, root);
    root.remove();
    expect(mount(<Prose markdown="## Setup" pagePath="" pageIds={PAGES} navigate={() => {}} hashLinks />).querySelector("a.dw-hash-link")?.getAttribute("href")).toBe("#setup");
  });

  it("PageView: takes only its own page's target, and counts the title line it drops", () => {
    const page = { ...PAGE, title: "Docker", content: "# Docker\n\n## Docker\n" };
    const settled = vi.fn();
    const root = mount(<PageView page={page} pageIds={PAGES} navigate={() => {}} target={at("docker-1", { page: "another-page" })} onTargetSettled={settled} />);
    expect(root.querySelector(".dw-prose h2")?.id).toBe("dw-h-docker-1");
    expect([into.mock.calls.length, settled.mock.calls.length]).toEqual([0, 0]);
    render(<PageView page={page} pageIds={PAGES} navigate={() => {}} target={at("docker-1", { page: page.id })} onTargetSettled={settled} hashLinks />, root);
    expect(scrolled()).toEqual(["dw-h-docker-1"]);
    expect(settled.mock.calls).toEqual([[1]]);
    expect(root.querySelector(".dw-prose a.dw-hash-link")?.getAttribute("href")).toBe("#docker-1");
  });
});

// On GitHub, a page whose text changed since it was verified: still cited, so it says both.
describe("a page that changed since it was verified", () => {
  const changed: UiReadResponse = { ...PAGE, description: null, changed_since_verified: true };

  it("says so over the page and beside its verified date, and what agents do meanwhile", () => {
    const el = mount(<PageView page={changed} pageIds={new Map()} navigate={() => {}} />);
    expect(el.querySelector(".dw-note")!.textContent).toBe("Changed since it was verified on 2026-10-15. Agents still cite it, and are told it changed, until someone on platform verifies it.");
    expect(el.querySelector(".dw-meta")!.textContent).toBe("citablein review windowrunbookowned by platformverified 2026-10-15, changed since");
    const same = mount(<PageView page={{ ...PAGE, description: null } as UiReadResponse} pageIds={new Map()} navigate={() => {}} />);
    expect(same.querySelector(".dw-note")).toBeNull();
    expect(same.textContent).not.toMatch(/changed since/i);
  });

  it("is in the overview's list with why, beside the pages past their review date", () => {
    const entry = { id: "rb-x", title: "X", path: "knowledge/x.md", owner_team: "platform", status: "canonical" as const, due: "2027-01-13", reason: "changed", detail: "changed since it was verified on 2026-10-15" };
    const el = mount(<StaleTable entries={[entry]} navigate={() => {}} />);
    expect([...el.querySelectorAll("tbody td")].map((d) => d.textContent)).toEqual(["X", "platform", "changed since it was verified on 2026-10-15"]);
    expect(mount(<StaleTable entries={[]} navigate={() => {}} />).textContent).toBe("Nothing is past its review date, or changed since it was verified.");
  });
});

// Local mode, a change waiting on a page (ui_page's `verified`): the notice, the change, Discard.
describe("a change waiting on a page", () => {
  const FIELDS: HistoryFields = {
    type: "runbook",
    status: "canonical",
    owner_team: "platform",
    acl: "internal",
    review_every: "90d",
    last_verified: "2026-10-15",
    applies_to: [],
    description: null,
    supersedes: [],
    sources: 1,
  };
  const side = (body: string, fields: Partial<HistoryFields> = {}) => ({ title: "Deploy to production", body, fields: { ...FIELDS, ...fields } });
  const WAITING: WaitingChange = {
    last_verified: "2026-10-15",
    version: "c".repeat(40),
    citable: true,
    change: { before: side("Soak for 30 minutes.\n"), after: side("Soak for 45 minutes.\n", { status: "draft" }) },
    sources_changed: false,
  };
  const draft: UiReadResponse = { ...PAGE, status: "draft", citable: false, gate_reason: "status is draft", description: null, verified: WAITING };

  it("says what agents cite in place of the draft's gate, and offers the change where the host can show it", () => {
    const shown = vi.fn();
    const el = mount(<PageView page={draft} pageIds={new Map()} navigate={() => {}} changeShown={false} onToggleChange={shown} />);
    const note = el.querySelector(".dw-waiting")!;
    expect(note.textContent).toBe("Changed since it was verified on 2026-10-15. Agents cite the verified version until someone on platform verifies the change. Show the change");
    expect(el.textContent).not.toContain("Agents won't cite this page");
    note.querySelector("button")!.click();
    expect(shown).toHaveBeenCalledTimes(1);
    // Past its review date, the verified version isn't cited either; with no host to show it, no button.
    const overdue: UiReadResponse = { ...draft, verified: { ...WAITING, citable: false, gate_reason: "past review date (due 2026-04-01), owned by platform" } };
    const late = mount(<PageView page={overdue} pageIds={new Map()} navigate={() => {}} />);
    expect(late.querySelector(".dw-waiting")!.textContent).toBe(
      "Changed since it was verified on 2026-10-15. Agents cite neither version until someone on platform verifies the change (the verified one: past review date (due 2026-04-01), owned by platform).",
    );
    // A draft with nothing waiting keeps its gate's note.
    const { verified: _none, ...nothing } = draft;
    const plain = mount(<PageView page={nothing} pageIds={new Map()} navigate={() => {}} />);
    expect(plain.textContent).toContain("Agents won't cite this page: status is draft.");
    expect(plain.querySelector(".dw-waiting")).toBeNull();
  });

  it("shows a change to the fields alone as one, and a source pin moved where the count is the same", () => {
    const only = mount(<ChangeView change={{ before: side("Same.\n"), after: side("Same.\n", { review_every: "30d" }) }} title="Changed" onClose={() => {}} />);
    expect([...only.querySelectorAll(".dw-change-fields div")].map((d) => d.textContent)).toEqual(["review every90d → 30d"]);
    expect(only.querySelectorAll(".dw-diff .dw-add, .dw-diff .dw-del")).toHaveLength(0);
    const pins = mount(<ChangeView change={{ before: side("Same.\n"), after: side("Same.\n") }} title="Changed" sourcesChanged onClose={() => {}} />);
    expect([...pins.querySelectorAll(".dw-change-fields div")].map((d) => d.textContent)).toEqual(["sourcessources changed"]);
    const none = mount(<ChangeView change={{ before: side("Same.\n"), after: side("Same.\n") }} title="Changed" onClose={() => {}} />);
    expect(none.querySelector(".dw-change-fields")).toBeNull();
    expect(none.querySelector("h2")!.textContent).toBe("Changed");
  });

  it("says the draft's save note in terms of the version agents cite", () => {
    const root = mount(<PrDone result={{ applied: true, id: "rb-x", path: "knowledge/runbooks/x.md", status: "draft", history: null }} what="Proposed" team="platform" waiting />);
    expect(root.textContent).toBe("Saved. It's a draft until someone on platform verifies the change; till then agents cite the version verified before it.");
  });

  describe("DiscardAction", () => {
    const caps: Capabilities = { mode: "local", login: "Luke", org: "acme", repo: null, writes: true, write_tools: ["draft_page", "propose_edit", "ui_discard", "verify"], teams: [], pro: [] };
    const page = { title: "Deploy to production", owner_team: "platform", verified: WAITING };
    const click = (root: HTMLElement, label: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

    it("asks first, then discards and says which version the page is again", async () => {
      const onDiscard = vi.fn(async () => ({ applied: true as const, id: "rb-deploy-prod", path: PAGE.path, status: "canonical", history: null, last_verified: "2026-10-15" }));
      const onDiscarded = vi.fn(async () => true);
      const root = mount(<DiscardAction caps={caps} page={page} onDiscard={onDiscard} onDiscarded={onDiscarded} />);
      expect(root.textContent).toBe("Discard the change…");
      click(root, "Discard the change…");
      await vi.waitFor(() => expect(root.textContent).toContain("Discard the change made to “Deploy to production” since it was verified on 2026-10-15?"));
      expect(root.textContent).toContain("files the change attached stay beside the page");
      expect(onDiscard).not.toHaveBeenCalled();
      click(root, "Discard it");
      await vi.waitFor(() => expect(root.textContent).toBe("Discarded: “Deploy to production” is the version verified on 2026-10-15 again."));
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    });

    it("shows the server's refusal, and is off where the policy doesn't allow it", async () => {
      const root = mount(<DiscardAction caps={caps} page={page} onDiscard={() => Promise.reject(new Error("`rb-deploy-prod` changed since you opened it"))} />);
      click(root, "Discard the change…");
      await vi.waitFor(() => expect(root.textContent).toContain("Discard it"));
      click(root, "Discard it");
      await vi.waitFor(() => expect(root.textContent).toContain("changed since you opened it"));
      const off = mount(<DiscardAction caps={{ ...caps, write_tools: ["verify"] }} page={page} onDiscard={vi.fn()} />);
      expect(off.querySelector("button")!.disabled).toBe(true);
      expect(off.textContent).toContain("Discarding is off here: the policy doesn't allow you `ui_discard`.");
    });
  });
});
