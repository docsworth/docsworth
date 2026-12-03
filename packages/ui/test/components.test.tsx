import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VerifyAction } from "../src/components/forms.js";
import { LinkGraph } from "../src/components/graph.js";
import { PageDetails, PageView, plainSnippet, Prose, ResultList } from "../src/components/pages.js";
import type { Target } from "../src/headings.js";
import type { Capabilities, Graph, MirrorReadResponse, ReadResponse, SearchResponse } from "../src/types.js";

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

  it("asks the owner to confirm the page is still true, then opens the verify PR", async () => {
    const onVerify = vi.fn(async () => pr);
    const root = mount(<VerifyAction caps={caps} page={PAGE} onVerify={onVerify} />);
    const verify = [...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!;
    verify.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Confirm that “Deploy to production” is still true as it stands."));
    expect(onVerify).not.toHaveBeenCalled();
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the verify PR")!.click();
    await vi.waitFor(() => expect(root.querySelector("a[href='https://github.com/acme/knowledge/pull/9']")?.textContent).toBe("PR #9"));
    expect(onVerify).toHaveBeenCalledOnce();
  });

  it("is off, with the reason, when this server can't verify", () => {
    const onVerify = vi.fn();
    const root = mount(<VerifyAction caps={{ ...caps, writes: false, write_tools: [], writes_off: "writes need github.repo in .knowledge/config.yaml and a GitHub token" }} page={PAGE} onVerify={onVerify} />);
    expect([...root.querySelectorAll("button")].find((b) => b.textContent === "Verify (still true)")!.disabled).toBe(true);
    expect(root.textContent).toContain("Verifying is off here: writes need github.repo in .knowledge/config.yaml and a GitHub token.");
  });
});

describe("PageDetails", () => {
  it("names the file, the review cadence and the next review date", () => {
    const root = mount(<PageDetails page={PAGE} repo={null} />);
    expect(root.textContent).toContain("knowledge/runbooks/deploy-production.md");
    expect(root.textContent).toContain("every 90d, next due 2027-01-13");
    expect(root.querySelector("a")).toBeNull();
  });

  it("links the file on GitHub when there's a repository, each part of its path encoded", () => {
    const root = mount(<PageDetails page={{ ...PAGE, path: "knowledge/run books/a#b?.md" }} repo="acme/knowledge" />);
    const a = root.querySelector("a")!;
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
