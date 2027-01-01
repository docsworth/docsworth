import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LAUNCHER } from "../scripts/release-guard.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";

// claude.ai and Cowork refuse a whole plugin that has a top-level bin/, though Claude Code
// loads it, and a directory listing reaches only the apps that can install the plugin. So the
// launcher lives in scripts/, and .mcp.json runs it by path.
describe("the plugin's layout", () => {
  const tracked = execFileSync("git", ["ls-files", "plugin"], { encoding: "utf8" }).split("\n").filter(Boolean);

  it("has no top-level bin/ folder", () => {
    expect(tracked.filter((f) => f.startsWith("plugin/bin/"))).toEqual([]);
  });

  it("runs the launcher the release guard reads", () => {
    const mcp = JSON.parse(readFileSync("plugin/.mcp.json", "utf8")) as { mcpServers: Record<string, unknown> };
    expect(mcp.mcpServers).toEqual({ docsworth: { command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/${LAUNCHER.replace(/^plugin\//, "")}`] } });
    expect(tracked).toContain(LAUNCHER);
  });

  it("names each skill as its folder is named, and its README lists them all and counts them", () => {
    const skills = tracked.flatMap((f) => /^plugin\/skills\/([^/]+)\/SKILL\.md$/.exec(f)?.[1] ?? []);
    // A path a page names is its author's words: unquoted, `$(…)` in one runs.
    for (const s of skills) for (const [, command] of readFileSync(`plugin/skills/${s}/SKILL.md`, "utf8").matchAll(/`(git [^`]*)`/g)) expect(command!.replace(/'[^']*'/g, ""), `${s}: ${command}`).not.toMatch(/<[^>]*path[^>]*>/);
    for (const s of skills) expect(splitFrontmatter(readFileSync(`plugin/skills/${s}/SKILL.md`, "utf8")).data, s).toMatchObject({ name: s, description: expect.stringMatching(/Use when /) });
    const readme = readFileSync("plugin/README.md", "utf8");
    expect([...readme.matchAll(/^  - `([a-z-]+)` /gm)].map((m) => m[1]).sort()).toEqual([...skills].sort());
    const count = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"][skills.length];
    expect([/each session, and (\w+) skills\./.exec(readme)?.[1], /^- \*\*(\w+) skills\.\*\*$/m.exec(readme)?.[1]?.toLowerCase()]).toEqual([count, count]);
  });
});
