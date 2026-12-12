import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LAUNCHER } from "../scripts/release-guard.js";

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
});
