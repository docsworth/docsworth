#!/usr/bin/env node
// Launches the Docsworth MCP server for Claude Code. DOCSWORTH_KNOWLEDGE_DIR and DOCSWORTH_BIN
// are read as docsworth-cli.mjs says.
//
// When the CLI is Docsworth's own script (DOCSWORTH_BIN naming it, or the copy npx installed
// for this release), it runs in this process: one node per server instead of two, and no npx
// asking the registry about a version it already has, which took about a second. Anything
// else is started as a command, as it always was.
import { homedir } from "node:os";
import { fail, findCli, knowledgeDir, PLUGIN_PACKAGE, runInProcess, spawnCli } from "./docsworth-cli.mjs";

// The repo reaches the server in the environment, never on the command line, which Windows
// runs through cmd.exe: a path would split at a space there, and what follows an `&` would
// run. A leading `~` is the home directory, as a shell would read it.
const dir = knowledgeDir(process.env, process.cwd());
process.env.DOCSWORTH_KNOWLEDGE_DIR = dir;

// npx runs in the home directory, so a .npmrc in the project can't send `@docsworth` to
// another registry. A local CLI runs in the repo, which one too old to read the variable
// serves by default. In this process, each runs where it would have been started.
const npx = ["npx", ["-y", PLUGIN_PACKAGE, "mcp"], homedir()];
const cli = findCli();

if (cli?.inProcess) {
  try {
    process.chdir(cli.fromNpx ? homedir() : dir);
    await runInProcess(cli.inProcess, ["mcp"]);
  } catch (e) {
    // Its modules didn't load, so it hadn't started: nothing has read stdin yet. A copy npx
    // left half-written is npx's to install again; a DOCSWORTH_BIN that won't load is said.
    if (!cli.fromNpx) fail(`couldn't start ${cli.inProcess}: ${e.message}`);
    spawnCli(...npx);
  }
} else spawnCli(...(cli ? [cli.spawn, ["mcp"], dir] : npx));
