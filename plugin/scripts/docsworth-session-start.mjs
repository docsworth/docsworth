#!/usr/bin/env node
// The plugin's SessionStart hook: before the first turn, tells the session that a team
// knowledge base is connected, what it holds, and when to search it first (`docsworth
// session-context`). The MCP server's own instructions arrive seconds later, behind a tool
// search. It says nothing, and exits 0, whenever it has nothing to say or can't say it:
//   - DOCSWORTH_SESSION_CONTEXT=off;
//   - no knowledge repo (`.knowledge/config.yaml` in DOCSWORTH_KNOWLEDGE_DIR, else the project);
//   - no Docsworth CLI here without the network, or one too old to have the command;
//   - anything fails.
// It runs the CLI in this process, offline: no npx, no second node.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findCli, knowledgeDir, loadProgram } from "./docsworth-cli.mjs";

// The hook's timeout (hooks.json) is a backstop: don't keep the session waiting on a hang.
setTimeout(() => process.exit(0), 4000).unref();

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
  // directory first, and a project can hold one. The command is given the repo's full path.
  process.chdir(homedir());
  const program = await loadProgram(cli.inProcess);
  const commands = program?.commands ?? [];
  // Commander exits the process on a parse error; this way it throws, and is caught below.
  program.exitOverride();
  for (const c of commands) c.exitOverride();
  // A CLI from before the command (0.6.0 and older) isn't run at all.
  if (!commands.some((c) => c.name() === "session-context")) return;
  await program.parseAsync(["session-context", "--hook", dir], { from: "user" });
}

/** The hook's input (`cwd`, `source`, ...), or {} when there's none or it isn't JSON. */
async function stdinJson() {
  if (process.stdin.isTTY) return {};
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

// Exit once what was printed is written (a pipe on macOS writes later), not when the CLI's
// handles close: a session's start shouldn't wait on them.
main()
  .catch(() => {})
  .finally(() => process.stdout.write("", () => process.exit(0)));
