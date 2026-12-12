#!/usr/bin/env node
// Runs a Docsworth CLI command for the plugin's skills, e.g.
//   node "${CLAUDE_PLUGIN_ROOT}/scripts/docsworth.mjs" memory-notes "${CLAUDE_PROJECT_DIR}" --json
// with the CLI the MCP server uses (docsworth-cli.mjs): DOCSWORTH_BIN, else the copy npx
// installed for this release, in this process; else npx. It runs where it's started, so give
// a command its paths: npx runs from the home directory.
import { homedir } from "node:os";
import { fail, findCli, PLUGIN_PACKAGE, runInProcess, spawnCli } from "./docsworth-cli.mjs";

const args = process.argv.slice(2);
const npx = ["npx", ["-y", PLUGIN_PACKAGE, ...args], homedir()];
const cli = findCli();

if (cli?.inProcess) {
  try {
    await runInProcess(cli.inProcess, args);
  } catch (e) {
    if (!cli.fromNpx) fail(`couldn't start ${cli.inProcess}: ${e.message}`);
    spawnCli(...npx);
  }
} else spawnCli(...(cli ? [cli.spawn, args, process.cwd()] : npx));
