#!/usr/bin/env node
// The plugin's PostToolUse hook on Claude's edits: the first time a session changes a file that a page in the
// team's knowledge base describes, it says so, and how to find the page (`docsworth describes --brief`). It names
// no page: src/core/describes.ts says why.
//
// After the edit, not before: what a PreToolUse hook adds is put next to the tool's result as this is, so Claude
// reads either at the same moment, and nothing short of refusing the edit is read sooner. Run after, it can't
// hold an edit up. The turn does wait for it: in the background (`async`), Claude would hear of it a turn later.
//
// In a session each file gets one answer, a folder that a page names is told once for all its files, and at most MOST
// are told. A run that's cut off before its answer leaves the file to its next edit. Like the SessionStart hook it says
// nothing, and exits 0, with DOCSWORTH_SESSION_CONTEXT=off, no knowledge repo, no Docsworth CLI here without the
// network or one too old to know, or when anything fails. It runs the CLI's code in this process, offline.
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findCli, knowledgeDir, stdinJson } from "./docsworth-cli.mjs";

const MOST = 5;

// The hook's timeout (hooks.json, 15 s) is a backstop: don't keep the turn waiting on a hang. It takes about a second or less, but 3 to 14
// on a computer busy with builds, where most messages were lost at 2.5.
const LIMIT = 14_000;
const started = Date.now();
setTimeout(() => process.exit(0), LIMIT).unref();

// A hook that can't answer mustn't cost every edit its limit: once this many runs in an hour gave none, the session's edits aren't asked about.
const TRIES = 3;
const HOUR = 3_600_000;

async function main() {
  if (process.env.DOCSWORTH_SESSION_CONTEXT === "off") return;
  const { session_id: session, cwd, tool_input: tool } = await stdinJson();
  const file = tool?.file_path ?? tool?.notebook_path;
  if (typeof session !== "string" || typeof file !== "string" || !isAbsolute(file)) return;
  const dir = knowledgeDir(process.env, process.env.CLAUDE_PROJECT_DIR || (typeof cwd === "string" && cwd) || process.cwd());
  if (!existsSync(join(dir, ".knowledge", "config.yaml"))) return;
  const cli = findCli();
  if (!cli?.inProcess) return;
  const first = marks(session);
  if (!first || first.had(`told-${MOST}`) || first.had(hash(file)) || first.unanswered() >= TRIES) return;
  // There while this runs, and left behind if it's cut off or fails.
  const run = `run-${started}-${process.pid}`;
  if (!first(run)) return;
  // From the home directory, for the reason the SessionStart hook gives.
  process.chdir(homedir());
  // This module alone: all of the CLI's commands take twice as long to load, at each file a session changes.
  const { agentSentence } = await import(pathToFileURL(join(dirname(cli.inProcess), "core", "describes.js")).href);
  // The file is marked only now that its answer is known: any sooner, and one whose run was cut off would never be told of. Of two edits
  // of it at once, the first to get here is the one that speaks, and so the one that takes its folders.
  let mine;
  const isMine = () => (mine ??= first(hash(file)));
  const additionalContext = await agentSentence(dir, file, new Date(), process.env, undefined, (folder) => isMine() && first(hash(folder)));
  // A place among the MOST is taken only to speak. Edits made at once run this at once, and each place is one's.
  if (isMine() && additionalContext && Array.from({ length: MOST }, (_, i) => `told-${i + 1}`).some(first))
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } })}\n`);
  first.answered(run);
}

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/**
 * What this session has asked and told: empty files in a folder of its own, in the temporary folder. `first(name)` makes one, and is
 * false where it's there already or can't be made: then nothing is said, since it might be said at every edit. Null where the folder
 * isn't this person's alone, as in a `/tmp` that others write to. `unanswered()`: how many runs of the last hour left theirs behind.
 * One younger than LIMIT may still be running.
 */
function marks(session) {
  try {
    const ours = join(tmpdir(), `docsworth-edits-${process.getuid?.() ?? "me"}`);
    mkdirSync(ours, { recursive: true, mode: 0o700 });
    const s = lstatSync(ours);
    if (!s.isDirectory() || (process.getuid && (s.uid !== process.getuid() || s.mode & 0o022))) return null;
    const folder = join(ours, hash(session));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const first = (name) => {
      try {
        closeSync(openSync(join(folder, name), "wx", 0o600));
        return true;
      } catch {
        return false;
      }
    };
    return Object.assign(first, {
      had: (name) => existsSync(join(folder, name)),
      answered: (run) => rmSync(join(folder, run)),
      unanswered: () => readdirSync(folder).filter((name) => {
        const age = started - Number(name.match(/^run-(\d+)-/)?.[1]);
        return age >= LIMIT && age < HOUR;
      }).length,
    });
  } catch {
    return null;
  }
}

// Exit once what was printed is written, as the SessionStart hook does.
main()
  .catch(() => {})
  .finally(() => process.stdout.write("", () => process.exit(0)));
