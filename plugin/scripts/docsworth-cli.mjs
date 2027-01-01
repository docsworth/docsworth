// Where the plugin's scripts find the Docsworth CLI: the MCP launcher, the two hooks
// and the skills' runner. Imported, never run.
//   DOCSWORTH_KNOWLEDGE_DIR  local clone of the knowledge repo (default: the current project)
//   DOCSWORTH_BIN            a local `docsworth` executable to use instead of the published
//                            package: an absolute path, needed to use Docsworth pro, which an
//                            npx-run CLI can't see
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The npm package to run, at exactly this release's version: a range would let a later
// publish reach every user before the plugin that names it is reviewed, and Anthropic's
// plugin directory refuses one. `agent-kb` on npm belongs to another publisher and nobody
// owns the bare `docsworth`: never fall back to either. test/package-name.test.ts keeps it
// equal to PACKAGE_NAME@PACKAGE_VERSION in src/core/version.ts, and the release guard
// refuses a release where it isn't.
const PLUGIN_PACKAGE = "@docsworth/cli@0.10.1";
export { PLUGIN_PACKAGE };

const NAME = PLUGIN_PACKAGE.slice(0, PLUGIN_PACKAGE.lastIndexOf("@"));
const VERSION = PLUGIN_PACKAGE.slice(PLUGIN_PACKAGE.lastIndexOf("@") + 1);

/**
 * The knowledge repo: DOCSWORTH_KNOWLEDGE_DIR, a leading `~` read as a shell would and a
 * relative path from `project`, else `project`.
 */
export function knowledgeDir(env, project) {
  return resolve(project, (env.DOCSWORTH_KNOWLEDGE_DIR || project).replace(/^~(?=$|[\\/])/, () => homedir()));
}

/**
 * The CLI to run:
 *  - `{ inProcess }`, a file this node can import, when it's known to be Docsworth's CLI:
 *    DOCSWORTH_BIN, an absolute path, resolving to `<package>/dist/cli.js` of a package named
 *    @docsworth/cli; or,
 *    with no DOCSWORTH_BIN, the copy npx installed for exactly PLUGIN_PACKAGE (`fromNpx`);
 *  - `{ spawn }`, any other DOCSWORTH_BIN, run as a command, as it always was;
 *  - null: none here without the network, so the launcher runs npx.
 */
export function findCli(env = process.env) {
  const bin = env.DOCSWORTH_BIN;
  if (bin) {
    // Only an absolute path: spawned, a bare name was looked up on PATH and a relative one in
    // the repo's directory, and resolved here either would be read from wherever this runs,
    // which can be a project someone else wrote (a `./docsworth` there, say).
    const real = isAbsolute(bin) ? realpath(bin) : null;
    if (real && basename(real) === "cli.js" && basename(dirname(real)) === "dist" && cliIn(dirname(dirname(real))) === real) return { inProcess: real };
    return { spawn: bin };
  }
  const copy = cliIn(join(npxDir(env), "node_modules", ...NAME.split("/")), VERSION);
  return copy ? { inProcess: copy, fromNpx: true } : null;
}

/**
 * The directory npx installs PLUGIN_PACKAGE in, and the only one read: npm names it for the
 * spec it was given (libnpmexec: the first 16 hex digits of the sha512 of the specs, sorted and
 * joined by newlines), and runs the package there when its name and version are the spec's,
 * checking nothing else. Another directory could hold a package of the same name and version
 * from elsewhere (a local directory, a tarball), so none is searched. A cache set only in
 * .npmrc isn't seen, and npx runs as before.
 */
export function npxDir(env = process.env) {
  // As npm reads it: `~` is the home directory, and a relative path is read from where npx
  // runs, which is the home directory.
  const set = env.npm_config_cache && resolve(homedir(), env.npm_config_cache.replace(/^~(?=$|[\\/])/, () => homedir()));
  const cache = set || (process.platform === "win32" ? join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "npm-cache") : join(homedir(), ".npm"));
  return join(cache, "_npx", createHash("sha512").update(PLUGIN_PACKAGE).digest("hex").slice(0, 16));
}

/** `<pkg>/dist/cli.js`, resolved, when `<pkg>` is @docsworth/cli (at `version`, if given) and its bin is that file. */
function cliIn(pkg, version) {
  try {
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.docsworth;
    if (manifest.name !== NAME || (version !== undefined && manifest.version !== version) || !/^(?:\.\/)?dist\/cli\.js$/.test(bin ?? "")) return null;
    const file = realpath(join(pkg, "dist", "cli.js"));
    return file && statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function realpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Run the CLI in this process, as `node <file> ...args` would: the CLI decides it's the main
 * module by `process.argv[1]` (`cli.js`), and runs its command. Resolves once its modules have
 * loaded; the command goes on from there. Rejects only if they don't load, before it started.
 */
export async function runInProcess(file, args) {
  process.argv = [process.execPath, file, ...args];
  await import(pathToFileURL(file).href);
}

/** A hook's input (`cwd`, `session_id`, ...), or {} when there's none or it isn't JSON. */
export async function stdinJson() {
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

/** Start the CLI as a command, as the plugin always did, and exit as it exits. */
export function spawnCli(cmd, args, cwd) {
  // Windows starts npx, and npm's .cmd shims, only through cmd.exe: each word is quoted, so a
  // space in DOCSWORTH_BIN arrives as it is. Quotes don't stop cmd.exe
  // expanding %VAR% (or !VAR!), and a quote or a line break would end the word, so a
  // DOCSWORTH_BIN with any of them is refused, not misread. No Windows path has them but %, !.
  // The same goes for each argument: the skills' runner passes the caller's.
  const windows = process.platform === "win32";
  const unsafe = /[%!"\x00-\x1f]/;
  if (windows && unsafe.test(cmd))
    fail(`DOCSWORTH_BIN (${JSON.stringify(cmd)}) has a %, !, " or control character, which cmd.exe would read as part of a command; use a path without them`);
  const arg = windows ? args.find((a) => unsafe.test(a)) : undefined;
  if (arg !== undefined) fail(`an argument (${JSON.stringify(arg)}) has a %, !, " or control character, which cmd.exe would read as part of a command`);
  const env = { ...process.env };
  const child = windows
    ? spawn([cmd, ...args].map((w) => `"${w}"`).join(" "), { stdio: "inherit", shell: true, cwd, env })
    : spawn(cmd, args, { stdio: "inherit", cwd, env });
  child.on("error", (e) => fail(`couldn't start ${cmd}: ${e.message}`));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => child.kill(s));
}

/** Say why on stderr, and exit 1. */
export function fail(message) {
  process.stderr.write(`docsworth: ${message}\n`);
  process.exit(1);
}
