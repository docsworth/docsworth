import { afterEach, describe, expect, it } from "vitest";
import { setAppBase } from "../src/base.js";
import { canCopy, copyOf, onlyHere, pageLink, pageMarkdown } from "../src/page-copy.js";
import type { UiReadResponse } from "../src/types.js";

// What a reader takes from a page: its link, its Markdown, and what a copy of it starts with.

const page = (over: Partial<UiReadResponse> = {}): UiReadResponse =>
  ({
    id: "rb-deploy-prod",
    path: "knowledge/runbooks/deploy-production.md",
    title: "Deploy to production",
    type: "runbook",
    status: "canonical",
    owner_team: "platform",
    acl: "internal",
    last_verified: "2026-10-20",
    description: "Ship a release.",
    content: "# Deploy to production\n\nSee [rollback](./rollback.md).\n",
    links: {},
    ...over,
  }) as UiReadResponse;

afterEach(() => setAppBase(""));

describe("a page's link", () => {
  it("is the page's address and nothing else, under the repo's own path where there is one", () => {
    expect(pageLink("rb-deploy-prod", "http://127.0.0.1:4747")).toBe("http://127.0.0.1:4747/p/rb-deploy-prod");
    setAppBase("/r/handbook");
    expect(pageLink("rb-deploy-prod", "https://docs.acme.test")).toBe("https://docs.acme.test/r/handbook/p/rb-deploy-prod");
    // Nothing of an id can start a query or a fragment.
    expect(pageLink("a?b#t=c/d", "https://docs.acme.test")).toBe("https://docs.acme.test/r/handbook/p/a%3Fb%23t%3Dc%2Fd");
  });

  it("opens only here on this computer's own address, not on a team server's", () => {
    expect(["127.0.0.1", "localhost", "docs.acme.test", "127.0.0.1.acme.test"].map(onlyHere)).toEqual([true, true, false, false]);
  });
});

describe("a page as Markdown", () => {
  it("has its title once, as a heading, and none of its frontmatter", () => {
    const md = "# Deploy to production\n\nSee [rollback](./rollback.md).\n";
    expect(pageMarkdown(page())).toBe(md);
    // The text doesn't start with the title: the heading is added.
    expect(pageMarkdown(page({ content: "See [rollback](./rollback.md)." }))).toBe(md);
    expect(pageMarkdown(page({ content: "\r\n# Deploy to production\r\n\r\nStep.\r\n" }))).toBe("# Deploy to production\n\nStep.\n");
    // Another first heading is the page's own.
    expect(pageMarkdown(page({ content: "# Before you start\n\nStep.\n" }))).toBe("# Deploy to production\n\n# Before you start\n\nStep.\n");
    expect(pageMarkdown(page({ content: "" }))).toBe("# Deploy to production\n");
  });

  it("holds the text as the reader is shown it, a hidden link's placeholder included", () => {
    expect(pageMarkdown(page({ content: "See [restricted page].\n" }))).toBe("# Deploy to production\n\nSee [restricted page].\n");
  });

  it("keeps an indented first line's indent, which makes it code", () => {
    expect(pageMarkdown(page({ content: "\n    npm test\n" }))).toBe("# Deploy to production\n\n    npm test\n");
  });
});

describe("what a copy starts with", () => {
  it("is the page's text, type, owner, audience and folder, under a title that says it's a copy", () => {
    expect(copyOf(page({ acl: "security" }), "knowledge")).toEqual({
      type: "runbook",
      title: "Copy of Deploy to production",
      owner_team: "platform",
      acl: "security",
      dir: "runbooks",
      description: "Ship a release.",
      body: "See [rollback](./rollback.md).\n",
      links_from: "knowledge/runbooks/deploy-production.md",
    });
  });

  it("leaves the place to the server for a page at the root, and for a service in a folder of its own", () => {
    const at = (path: string, type: UiReadResponse["type"] = "guide") => copyOf(page({ path, type }), "knowledge/").dir;
    // A folder there with the root's own name in full, or the server would read it from the repository's top.
    expect([at("knowledge/knowledge/x.md"), at("knowledge/knowledge/a/x.md")]).toEqual(["knowledge/knowledge", "knowledge/knowledge/a"]);
    expect(at("knowledge/index.md")).toBeUndefined();
    expect(at("knowledge/services/payments/index.md", "service")).toBeUndefined();
    // Not a service, not its index, or not in the services folder: a page in a folder like any other.
    expect(at("knowledge/services/payments/index.md")).toBe("services/payments");
    expect(at("knowledge/services/payments/api.md", "service")).toBe("services/payments");
    expect(at("knowledge/platform/payments/index.md", "service")).toBe("platform/payments");
  });

  it("fits the title's limit, and gives the editor its own line endings", () => {
    const c = copyOf(page({ title: "x".repeat(200), content: "One.\r\nTwo.\r\n" }), "knowledge");
    expect(c.title).toHaveLength(200);
    expect(c.body).toBe("One.\nTwo.\n");
    // A YAML block's lines, which draft_page would refuse.
    expect(copyOf(page({ description: "Ship a release,\n  then watch it.\n" }), "knowledge").description).toBe("Ship a release, then watch it.");
    expect(copyOf(page({ description: " \n" }), "knowledge")).not.toHaveProperty("description");
  });

  it("is for the types Capture writes: not an ADR, nor a mirrored page's", () => {
    expect(["runbook", "service", "guide", "policy", "adr", "constructor"].map(canCopy)).toEqual([true, true, true, true, false, false]);
  });
});
