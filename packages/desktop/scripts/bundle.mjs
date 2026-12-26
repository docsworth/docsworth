// Builds Docsworth.app, for this Mac (Apple silicon), signed ad hoc: the Swift app, Node, and the
// CLI as npm gets it. Run `npm run build` first, or give it a tarball.
//
//   node packages/desktop/scripts/bundle.mjs [--out <dir>] [--tarball <docsworth-cli.tgz>]
//
// Everything inside is pinned: Node by node-pin.json's SHA-256, the CLI's packages at
// package-lock.json's versions. (`npm install <tarball>` would take whatever npm has that day.)

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ACCENT, icon } from "../../ui/scripts/draw-icon.mjs";
import { shipped } from "./shipped.mjs";

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, "../../..");
const { values: opts } = parseArgs({ options: { out: { type: "string" }, tarball: { type: "string" } } });
const out = resolve(opts.out ?? join(HERE, "../build"));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const run = (program, ...args) => execFileSync(program, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 26 });

/** Node's archive for this Mac, from the cache or nodejs.org, and refused unless it's the one pinned. */
async function nodeArchive() {
  const pin = readJson(join(HERE, "node-pin.json"));
  const name = `node-v${pin.version}-darwin-arm64`;
  const cache = join(homedir(), "Library/Caches/docsworth-desktop");
  const archive = join(cache, `${name}.tar.xz`);
  if (!existsSync(archive)) {
    const url = `https://nodejs.org/dist/v${pin.version}/${name}.tar.xz`;
    console.log(`bundle: downloading ${url}`);
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`${url} answered ${answer.status}`);
    mkdirSync(cache, { recursive: true });
    writeFileSync(`${archive}.part`, Buffer.from(await answer.arrayBuffer()));
    renameSync(`${archive}.part`, archive);
  }
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (sha256 !== pin.sha256) throw new Error(`${archive} isn't the Node that node-pin.json names: its SHA-256 is ${sha256}, not ${pin.sha256}. Delete it to download it again`);
  return { archive, binary: `${name}/bin/node`, version: pin.version };
}

/** The CLI as npm gets it, with its packages beside it. */
function installCli(to, scratch) {
  const tarball = opts.tarball ? resolve(opts.tarball) : join(scratch, JSON.parse(run("npm", "pack", "--json", "--ignore-scripts", "--pack-destination", scratch))[0].filename);
  mkdirSync(to, { recursive: true });
  run("tar", "-xzf", tarball, "--strip-components", "1", "-C", to);
  if (!existsSync(join(to, "dist/cli.js")) || !existsSync(join(to, "dist/web/index.html"))) throw new Error(`${basename(tarball)} holds no built CLI and web app: run \`npm run build\` first`);
  const lock = readJson(join(ROOT, "package-lock.json"));
  const packages = shipped(lock);
  for (const at of packages) {
    const installed = readJson(join(ROOT, at, "package.json")).version;
    if (installed !== lock.packages[at].version) throw new Error(`${at} is ${installed} here and ${lock.packages[at].version} in package-lock.json: run \`npm ci\``);
    // A package nested in this one is copied as its own entry, if the CLI needs it.
    cpSync(join(ROOT, at), join(to, at), { recursive: true, filter: (from) => from !== join(ROOT, at, "node_modules") });
  }
  const native = readdirSync(join(to, "node_modules"), { recursive: true }).filter((f) => /\.(node|dylib|so)$/.test(f));
  if (native.length) throw new Error(`the CLI's packages hold native code, which would need signing: ${native.join(", ")}`);
  return packages.length;
}

function drawIcon(resources, scratch) {
  const set = join(scratch, "AppIcon.iconset");
  mkdirSync(set);
  // macOS's own grid: a square of 824 points in 1024.
  for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) writeFileSync(join(set, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`), icon(size * scale, ACCENT, 100 / 1024));
  run("iconutil", "-c", "icns", set, "-o", join(resources, "AppIcon.icns"));
}

const { version } = readJson(join(ROOT, "package.json"));
const node = await nodeArchive();
const scratch = mkdtempSync(join(tmpdir(), "docsworth-bundle-"));
try {
  const app = join(scratch, "Docsworth.app");
  const contents = join(app, "Contents");
  for (const dir of ["MacOS", "Helpers", "Resources"]) mkdirSync(join(contents, dir), { recursive: true });
  writeFileSync(join(contents, "Info.plist"), readFileSync(join(HERE, "Info.plist"), "utf8").replaceAll("@VERSION@", version));

  const swift = ["build", "-c", "release", "--arch", "arm64", "--package-path", join(HERE, ".."), "--product", "Docsworth"];
  run("swift", ...swift);
  cpSync(join(run("swift", ...swift, "--show-bin-path").trim(), "Docsworth"), join(contents, "MacOS/Docsworth"));

  run("tar", "-xJf", node.archive, "--strip-components", "2", "-C", join(contents, "Helpers"), node.binary);
  const packages = installCli(join(contents, "Resources/cli"), scratch);
  drawIcon(join(contents, "Resources"), scratch);

  // From the inside out. Node compiles what it runs, and needs nothing else of the hardened runtime.
  const sign = (path, ...more) => run("codesign", "--force", "--sign", "-", "--options", "runtime", ...more, path);
  sign(join(contents, "Helpers/node"), "--entitlements", join(HERE, "node.entitlements"));
  sign(app);
  run("codesign", "--verify", "--deep", "--strict", app);

  mkdirSync(out, { recursive: true });
  rmSync(join(out, "Docsworth.app"), { recursive: true, force: true });
  // Cloned, not moved: the scratch folder may be on another volume.
  run("cp", "-cR", app, join(out, "Docsworth.app"));
  console.log(`bundle: ${join(out, "Docsworth.app")}, Docsworth ${version}, Node ${node.version}, ${packages} packages, signed ad hoc`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
