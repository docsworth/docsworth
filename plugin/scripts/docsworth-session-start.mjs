#!/usr/bin/env node
// The plugin's SessionStart hook: before the first turn, tells the session that a team
// knowledge base is connected, what it holds, and when to search it first (`docsworth
// session-context`). The MCP server's own instructions arrive seconds later, behind a tool
// search. It says nothing, and exits 0, whenever it has nothing to say or can't say it:
//   - DOCSWORTH_SESSION_CONTEXT=off;
//   - no knowledge repo (`.knowledge/config.yaml` in DOCSWORTH_KNOWLEDGE_DIR, else the project);
//   - no Docsworth CLI here without the network, or one too old to have the module;
//   - anything fails.
// It runs the CLI's code in this process, offline: no npx, no second node.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findCli, knowledgeDir, stdinJson } from "./docsworth-cli.mjs";

// The hook's timeout (hooks.json, 15 s) is a backstop: don't keep the session waiting on a hang. It takes well under
// a second, but several on a computer busy with builds, and a session that starts without the pointer is never told.
// At 4 s here and 5 s there, 14 of 45 sessions did (dogfood round 7).
setTimeout(() => process.exit(0), 14_000).unref();

async function main() {
  if (process.env.DOCSWORTH_SESSION_CONTEXT === "off") return;
  const input = await stdinJson();
  // The project as the session started it, as the MCP server sees it: not where a `cd` left
  // the session before a compact or a clear.
  const project = process.env.CLAUDE_PROJECT_DIR || (typeof input.cwd === "string" && input.cwd) || process.cwd();
  const dir = knowledgeDir(process.env, project);
  // Before loading anything: most projects have no knowledge repo.
  if (!existsSync(join(dir, ".knowledge", "config.yaml"))) return;
  const cli = findCli();
  if (!cli?.inProcess) return;
  // Run from the home directory, never from the project (which may be the knowledge repo
  // itself): on Windows a program the CLI starts by name (`gh`) is looked for in the working
  // directory first, and a project can hold one. The module is given the repo's full path.
  process.chdir(homedir());
  // This module alone, not the command: all of the CLI is twice the files, and on a busy computer loading them was most of the wait.
  // A CLI from before it (0.6.0 and older) has no such file, and nothing is said.
  const { sessionContextAt } = await import(pathToFileURL(join(dirname(cli.inProcess), "core", "session-context.js")).href);
  const pointer = sessionContextAt(dir, new Date());
  if (!("text" in pointer)) return;
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: pointer.text } })}\n`);
}

// Exit once what was printed is written (a pipe on macOS writes later), not when the module's
// handles close: a session's start shouldn't wait on them.
main()
  .catch(() => {})
  .finally(() => process.stdout.write("", () => process.exit(0)));
