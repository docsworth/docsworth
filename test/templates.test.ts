import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lintRepo } from "../src/core/lint.js";
import { buildNewPage, NEW_PAGE_PREFIX } from "../src/core/new-page.js";
import { loadRepo } from "../src/core/repo.js";
import { NEW_PAGE_DIR, PAGE_TEMPLATES } from "../src/core/templates.js";
import { copyAcme, NOW } from "./helpers.js";

// Capture's templates (src/core/templates.ts): each one, built into a page where draft_page puts
// it, lints clean there. Lint asks no sections of any type, so the runbook's are also held to
// the skills compiler's contract as docs/format-spec.md states it (pro's own test compiles one).

const TYPES = ["runbook", "service", "guide", "policy"] as const;
/** Who acme's CODEOWNERS gives each type's directory. */
const OWNER = { runbook: "platform", service: "payments", guide: "devex", policy: "devex" } as const;

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

describe("page templates", () => {
  it("each lints clean where draft_page would put it", () => {
    for (const type of TYPES) {
      const acme = copyAcme();
      cleanups.push(acme.cleanup);
      const built = buildNewPage(loadRepo(acme.root), {
        type,
        title: `A new ${type}`,
        id: `${NEW_PAGE_PREFIX[type]}-template-check`,
        slug: "template-check",
        ownerTeam: OWNER[type],
        status: "draft",
        body: PAGE_TEMPLATES[type],
        now: NOW,
      });
      if (!built.ok) throw new Error(`${type}: ${JSON.stringify(built.problem)}`);
      expect(built.path).toContain(`/${NEW_PAGE_DIR[type]}/`);
      mkdirSync(dirname(join(acme.root, built.path)), { recursive: true });
      writeFileSync(join(acme.root, built.path), built.content);
      const repo = loadRepo(acme.root);
      expect(repo.byPath.has(built.path), type).toBe(true);
      expect(lintRepo(repo, NOW).diagnostics.filter((d) => d.path === built.path), type).toEqual([]);
    }
  });

  it("are sections to fill in: `##` headings, each with a prompt in italics", () => {
    for (const type of TYPES) {
      const parts = PAGE_TEMPLATES[type].split(/^## /m);
      expect(parts[0], type).toBe("");
      for (const part of parts.slice(1)) expect(part, type).toMatch(/^[^\n]+\n\n(?:1\. |- )?_[^_\n]+_\n\n?$/);
    }
  });

  it("give a runbook exactly the sections format-spec.md says the skills compiler reads", () => {
    const spec = readFileSync("docs/format-spec.md", "utf8");
    const table = spec.slice(spec.indexOf("## Runbook sections"), spec.indexOf("## Compiled skills"));
    const documented = [...table.matchAll(/^\| `## ([^`]+)` \|/gm)].map((m) => m[1]);
    expect(documented).toEqual(["When to use", "Steps", "Checks", "Rollback"]);
    expect([...PAGE_TEMPLATES.runbook.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual(documented);
  });
});
