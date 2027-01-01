import { afterEach, describe, expect, it } from "vitest";
import { lintRepo } from "../src/core/lint.js";
import { startsWithDetails } from "../src/core/opening.js";
import { INDEX, makeRepo, NOW, page } from "./helpers.js";

// Whether a page starts with its details before it says what it's for, and lint's warning where it does.

const LIST = "# Drain a node\n\n- Cordon it.\n- Drain it.\n";

describe("startsWithDetails", () => {
  it.each([
    ["a sentence under its title", "# Drain a node\n\nTakes a node out before maintenance.\n\n- Cordon it.\n"],
    ["a sentence with no title", "Takes a node out before maintenance.\n"],
    ["a sentence under a second heading", "# Drain a node\n\n## Overview\n\nTakes a node out.\n"],
    ["the title written twice", "# Drain a node\n\n# Drain a node\n\n### Overview\n\nTakes a node out.\n"],
    ["when to use it, as a list", "# Drain a node\n\n## When to use\n\n- `NodeDiskFull` fires.\n\n## Steps\n\n1. Cordon it.\n"],
    ["a quote that says it", "# Drain a node\n\n> **Purpose:** take a node out.\n\n- Cordon it.\n"],
    ["a sentence after a comment and a rule", "<!-- owners: edit below -->\n\n# Drain a node\n\n---\n\nTakes a node out.\n"],
    ["a sentence after where it was copied from", "> Captured from <https://acme.example/t/1> on 2026-11-02. Review it before merging.\n\n# Drain a node\n\nTakes a node out.\n"],
    ["a sentence written in HTML", "<p>Takes a node out before maintenance.</p>\n\n- Cordon it.\n"],
    ["nothing but a title", "# Untitled\n"],
    ["nothing", ""],
  ])("isn't so of %s", (_what, body) => expect(startsWithDetails({ body })).toBe(false));

  it.each([
    ["a list", LIST],
    ["numbered steps, though they're under a heading", "# Drain a node\n\n## Steps\n\n1. Cordon it.\n\nThen say so.\n"],
    ["a list after a comment", `<!-- owners: edit below -->\n\n${LIST}`],
    ["a table", "# Limits\n\n| Limit | Value |\n|---|---|\n| Nodes | 40 |\n\nPer region.\n"],
    ["code", "# Drain a node\n\n```sh\nkubectl drain node-1\n```\n\nWait for it.\n"],
    ["when to use it, but only after the steps", "# Drain a node\n\n## Steps\n\n1. Cordon it.\n\n## When to use\n\n- A disk is full.\n"],
    ["only where it was copied from", `> Captured from <https://acme.example/t/1> on 2026-11-02. Review it before merging.\n\n${LIST}`],
    ["only where it was promoted from", `# Drain a node\n\n> Promoted from [confluence](https://acme.example/1) on 2026-11-02. Review it.\n\n- Cordon it.\n`],
  ])("is so of one that opens with %s", (_what, body) => {
    expect(startsWithDetails({ body })).toBe(true);
    expect(startsWithDetails({ body, description: "  " })).toBe(true);
    expect(startsWithDetails({ body, description: "Take a node out before maintenance." })).toBe(false);
  });
});

describe("lint", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));
  const warned = (files: Record<string, string>) => {
    const repo = makeRepo({ ...INDEX, ...files });
    cleanups.push(repo.cleanup);
    const r = lintRepo(repo, NOW);
    return { paths: r.diagnostics.filter((d) => d.rule === "no-opening").map((d) => d.path), errors: r.errors, all: r.diagnostics };
  };
  const bare = (fm: Record<string, unknown>) => page({ description: null, ...fm }, LIST);

  it("warns of a page that starts with its details, canonical or a draft, and fails nothing for it", () => {
    const r = warned({ "knowledge/guides/one.md": bare({ id: "one" }), "knowledge/guides/two.md": bare({ id: "two", status: "draft" }), "knowledge/guides/said.md": bare({ id: "said", description: "Take a node out." }) });
    expect(r.paths).toEqual(["knowledge/guides/one.md", "knowledge/guides/two.md"]);
    expect(r.errors).toBe(0);
    expect(r.all.find((d) => d.rule === "no-opening")).toEqual({ severity: "warning", path: "knowledge/guides/one.md", rule: "no-opening", message: "starts with its details: say what the page is for in its first sentence, or in its `description`" });
  });

  it.each([
    ["a retired page", "knowledge/guides/old.md", { status: "deprecated" }],
    ["a record of one day", "knowledge/guides/2026-10-02-outage.md", {}],
    ["a postmortem", "knowledge/postmortems/disk.md", {}],
    ["a folder's index", "knowledge/guides/index.md", {}],
    ["a folder's README", "knowledge/guides/README.md", {}],
    ["a glossary", "knowledge/guides/glossary.md", {}],
    ["a draft that import wrote", "knowledge/notion/drain.md", { status: "draft", notion_id: "a".repeat(32) }],
    ["one it wrote from Confluence", "knowledge/confluence/drain.md", { status: "draft", confluence_id: "3112964" }],
  ])("says nothing of %s", (_what, path, fm) => {
    // The same page beside it is warned of, so it's what it is that's passed over.
    expect(warned({ [path]: bare({ id: "it", ...fm }), "knowledge/guides/one.md": bare({ id: "one" }) }).paths).toEqual(["knowledge/guides/one.md"]);
  });

  it("warns of an imported page once its team has verified it", () => {
    expect(warned({ "knowledge/notion/drain.md": bare({ id: "drain", notion_id: "a".repeat(32) }) }).paths).toEqual(["knowledge/notion/drain.md"]);
  });
});
