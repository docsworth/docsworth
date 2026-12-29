// Makes the Mac app that others download: built from what npm serves, signed, notarized by Apple, in a disk
// image, with the feed that offers it to those who have an older one. It publishes nothing: it ends with the
// commands that do (docs/releasing.md).
//
//   node packages/desktop/scripts/release.mjs <version>    from a clean checkout of that release's tag
//   node packages/desktop/scripts/release.mjs --trial      the same from any checkout, never to be published
//   node packages/desktop/scripts/release.mjs --rehearse   with no key of ours, and so nothing Apple checks
//
// The keys stay in the keychain, which asks the person before a program first uses one: the certificate, the
// notary service's (`xcrun notarytool store-credentials docsworth-notary`) and the updates' (Sparkle's
// `generate_keys --account docsworth`, whose public half is release.json's updateKey).

import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, "../../..");
const TOOLS = join(HERE, "../.build/artifacts/sparkle/Sparkle/bin");
const RELEASE = JSON.parse(readFileSync(join(HERE, "release.json"), "utf8"));
const FEED = `https://github.com/${RELEASE.repo}/releases/download/${RELEASE.feedTag}/appcast.xml`;
/** The programs that are signed, and the rights each should have. */
const SIGNED = { "": [], "Contents/Helpers/node": ["com.apple.security.cs.allow-jit"], "Contents/Frameworks/Sparkle.framework": [], "Contents/Frameworks/Sparkle.framework/Versions/B/Autoupdate": [], "Contents/Frameworks/Sparkle.framework/Versions/B/Updater.app": [] };

const parts = (version) => version.split(".").map(Number);
/** Below, at or above zero, as `a` is lower than, the same as or higher than `b`. */
export const compare = (a, b) => parts(a).map((n, i) => n - parts(b)[i]).find((d) => d !== 0) ?? 0;

/**
 * Every reason this can't be released; empty when it can.
 * @param {{ version: string, packageVersion: string, changes: string, head: string, tagged: string | null, npm: string | null, github: string | null, offered: string | null }} s
 *   `head`: this checkout's commit, and `tagged` the public tag's. `npm` and `github`: the SHA-256 of the tarball each serves. `offered`: the version in the feed.
 */
export function problems(s) {
  if (!/^\d+\.\d+\.\d+$/.test(s.version)) return [`"${s.version}" isn't a version, such as 1.2.3`];
  const out = [];
  if (s.packageVersion !== s.version) out.push(`this checkout is ${s.packageVersion}, not ${s.version}`);
  if (s.changes) out.push(`this checkout has changes of its own:\n${s.changes}`);
  if (!s.tagged) out.push(`${RELEASE.repo} has no tag v${s.version}`);
  else if (s.tagged !== s.head) out.push(`this checkout is at ${s.head}, and ${RELEASE.repo}'s v${s.version} at ${s.tagged}`);
  if (!s.npm) out.push(`npm doesn't serve ${RELEASE.package} ${s.version}: release that first`);
  if (!s.github) out.push(`the release v${s.version} has no tarball`);
  if (s.npm && s.github && s.npm !== s.github) out.push(`npm serves another tarball than the release v${s.version} holds`);
  if (s.offered && compare(s.version, s.offered) <= 0) out.push(`the feed offers ${s.offered} already, and never goes back`);
  return out;
}

/** What's wrong with the app that was built, before it's signed: it's the one with this name, version, address and key, or it isn't released. */
export function appProblems(plist, wanted) {
  return Object.entries(wanted).flatMap(([key, value]) => (plist[key] === value ? [] : [`the app's ${key} is ${JSON.stringify(plist[key])}, not ${JSON.stringify(value)}`]));
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The highest version a feed offers. One that names none can't be read, and is no reason to go on. */
export function highest(feed) {
  const versions = [...feed.matchAll(/<sparkle:version>(\d+\.\d+\.\d+)<\/sparkle:version>/g)].map((m) => m[1]);
  if (!versions.length) throw new Error("the feed that's out there names no version");
  return versions.sort(compare).at(-1);
}

const runHere = (program, ...args) => execFileSync(program, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });

/**
 * What the command does. A test gives it a world of its own: `run`, which every program goes through, `get` for
 * the feed that's out there, `root` for the checkout, `made` for where releases are put, and release.json's `config`.
 */
export async function release(argv, { run: program = runHere, get = fetch, root = ROOT, made = join(HERE, "../build/release"), config = RELEASE, say = console.log } = {}) {
  const run = (...command) => program(...command).trimEnd();
  /** What it prints, or null where it fails. */
  const ask = (...command) => {
    try {
      return run(...command);
    } catch {
      return null;
    }
  };
  const step = (text) => say(`release: ${text}`);

  /** The tarball that npm serves, and that it's the release's own, which was made and checked in public. */
  async function look(version, scratch) {
    const name = `docsworth-cli-${version}.tgz`;
    for (const dir of ["npm", "github"]) mkdirSync(join(scratch, dir));
    ask("npm", "pack", `${config.package}@${version}`, "--pack-destination", join(scratch, "npm"));
    ask("gh", "release", "download", `v${version}`, "--repo", config.repo, "--pattern", name, "--dir", join(scratch, "github"));
    const answer = await get(FEED);
    // No feed is before the first release. Any other answer says nothing of what's offered.
    if (!answer.ok && answer.status !== 404) throw new Error(`${FEED} answered ${answer.status}`);
    const found = (dir) => (existsSync(join(scratch, dir, name)) ? sha256(join(scratch, dir, name)) : null);
    return {
      tarball: join(scratch, "npm", name),
      state: {
        version, packageVersion: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, changes: run("git", "status", "--porcelain"), head: run("git", "rev-parse", "HEAD"),
        tagged: ask("gh", "api", `repos/${config.repo}/commits/refs/tags/v${version}`, "--jq", ".sha"), npm: found("npm"), github: found("github"),
        offered: answer.ok ? highest(await answer.text()) : null,
      },
    };
  }

  /** Has Apple check a file, and fails with its reasons. Then the answer is stapled on, for a Mac that's offline. */
  function notarize(file, scratch) {
    step(`Apple is checking ${file.split("/").at(-1)}; it takes minutes`);
    let sent = file;
    if (file.endsWith(".app")) run("ditto", "-c", "-k", "--keepParent", file, (sent = join(scratch, "app.zip")));
    const profile = ["--keychain-profile", config.notaryProfile];
    const { id, status } = JSON.parse(run("xcrun", "notarytool", "submit", sent, ...profile, "--wait", "--output-format", "json"));
    if (status !== "Accepted") throw new Error(`Apple said ${status}:\n${run("xcrun", "notarytool", "log", id, ...profile)}`);
    run("xcrun", "stapler", "staple", file);
  }

  /** Every program in the app is signed by us, hardened, with the rights it should have and no more. */
  function checkSignatures(app) {
    for (const [path, rights] of Object.entries(SIGNED)) {
      const at = join(app, path);
      const said = program("/bin/sh", "-c", 'codesign -dvv "$1" 2>&1', "sh", at);
      const has = [...run("codesign", "-d", "--entitlements", "-", "--xml", at).matchAll(/<key>([^<]*)<\/key>/g)].map((m) => m[1]);
      const wrong = [!said.includes(`TeamIdentifier=${config.team}\n`) && "isn't signed by our team", !/flags=0x[0-9a-f]+\([^)]*\bruntime\b/.test(said) && "isn't hardened", !/^Timestamp=/m.test(said) && "has no timestamp of Apple's", String(has) !== String(rights) && `has the rights [${has}], not [${rights}]`].filter(Boolean);
      if (wrong.length) throw new Error(`${path || "the app"} ${wrong.join(", ")}`);
    }
  }

  const { values: how, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { trial: { type: "boolean" }, rehearse: { type: "boolean" } } });
  const real = !how.trial && !how.rehearse;
  if (positionals.length !== (real ? 1 : 0) || (how.trial && how.rehearse)) throw new Error("give it the version to release, or --trial, or --rehearse");
  const version = real ? positionals[0] : JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const out = join(made, real ? version : how.trial ? "trial" : "rehearsal");
  const scratch = mkdtempSync(join(tmpdir(), "docsworth-release-"));
  try {
    // Everything that can be wrong is looked at first, before minutes go into building.
    let tarball;
    if (real) {
      const found = await look(version, scratch);
      const wrong = problems(found.state);
      if (wrong.length) throw new Error(`this can't be released:\n- ${wrong.join("\n- ")}`);
      tarball = found.tarball;
    }
    run("swift", "package", "--package-path", join(HERE, ".."), "resolve", "--force-resolved-versions");
    let key = ["--account", config.updateAccount];
    let shown = config.updateKey;
    if (how.rehearse) {
      const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
      key = ["--ed-key-file", join(scratch, "key")];
      writeFileSync(key[1], Buffer.from(jwk.d, "base64url").toString("base64"), { mode: 0o600 });
      shown = Buffer.from(jwk.x, "base64url").toString("base64");
    } else {
      if (!shown) throw new Error(`release.json names no updateKey. Make one with\n  ${relative(root, TOOLS)}/generate_keys --account ${config.updateAccount}\nand put the public key it shows there`);
      const kept = ask(join(TOOLS, "generate_keys"), ...key, "-p");
      if (kept !== shown) throw new Error(`the keychain's update key is ${kept ?? "missing"}, and release.json's ${shown}: an update signed with another is refused by every app that's out there`);
      if (!run("security", "find-identity", "-v", "-p", "codesigning").includes(`"${config.identity}"`)) throw new Error(`the keychain has no valid "${config.identity}"`);
      if (ask("xcrun", "notarytool", "history", "--keychain-profile", config.notaryProfile) === null) throw new Error(`Apple's notary service doesn't take the keychain's "${config.notaryProfile}". Make it with\n  xcrun notarytool store-credentials ${config.notaryProfile}`);
    }

    // Its install scripts would run with these keys in reach, and nothing here needs one.
    if (real) {
      step("installing the lockfile's packages");
      run("npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund");
    }
    step(`building Docsworth ${version}`);
    run(process.execPath, join(HERE, "bundle.mjs"), "--out", scratch, "--feed", FEED, "--key", shown, ...(tarball ? ["--tarball", tarball] : []));
    const app = join(scratch, "Docsworth.app");
    const wrong = appProblems(JSON.parse(run("plutil", "-convert", "json", "-o", "-", join(app, "Contents/Info.plist"))), {
      CFBundleIdentifier: config.bundle, CFBundleVersion: version, CFBundleShortVersionString: version, SUFeedURL: FEED, SUPublicEDKey: shown, SUVerifyUpdateBeforeExtraction: true, SURequireSignedFeed: true, SURequireFeedBundleIdentifier: true,
    });
    if (wrong.length) throw new Error(wrong.join("\n"));

    if (!how.rehearse) {
      step(`signing it as ${config.identity}`);
      run("/bin/sh", join(HERE, "sign.sh"), app, config.identity);
      checkSignatures(app);
      notarize(app, scratch);
    }

    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const image = join(out, `Docsworth-${version}${real ? "" : how.trial ? "-trial" : "-rehearsal"}.dmg`);
    const inside = join(scratch, "image");
    mkdirSync(inside);
    const shipped = join(inside, "Docsworth.app");
    renameSync(app, shipped); // the very one that was checked
    symlinkSync("/Applications", join(inside, "Applications"));
    run("/bin/sh", join(HERE, "image.sh"), inside, image, "ULMO");
    if (!how.rehearse) {
      run("codesign", "--sign", config.identity, "--timestamp", "--identifier", `${config.bundle}.image`, image);
      notarize(image, scratch);
      // As macOS will when someone opens it.
      for (const [file, ...as] of [[shipped, "execute"], [image, "open", "--context", "context:primary-signature"]]) {
        const said = program("/bin/sh", "-c", 'spctl --assess --verbose --type "$@" 2>&1; true', "sh", ...as, file);
        if (!said.includes("source=Notarized Developer ID")) throw new Error(`macOS wouldn't open it: ${said}`);
        run("xcrun", "stapler", "validate", file);
      }
    }

    const notes = join(root, `docs/release-notes/v${version}.md`);
    if (existsSync(notes)) cpSync(notes, image.replace(/dmg$/, "md"));
    run(join(TOOLS, "generate_appcast"), ...key, "--download-url-prefix", `https://github.com/${config.repo}/releases/download/v${version}/`, "--link", `https://github.com/${config.repo}/releases`, "--embed-release-notes", "--maximum-deltas", "0", out);
    rmSync(image.replace(/dmg$/, "md"), { force: true });
    const feed = join(out, "appcast.xml");
    run(join(TOOLS, "sign_update"), ...key, "--verify", feed);
    if (highest(readFileSync(feed, "utf8")) !== version) throw new Error(`the feed offers another version than ${version}`);

    step(`made ${relative(root, image)}, SHA-256 ${sha256(image)}, and ${relative(root, feed)}`);
    if (!real) return step(how.trial ? "a trial: open the image and try the app, and publish neither" : "a rehearsal: signed with no key of ours, so only this Mac opens it");
    step("nothing is published yet. These do it, in this order: the feed last, since it's what offers the new version.");
    say(`
gh release upload v${version} ${relative(root, image)} ${relative(root, feed)} --repo ${config.repo}
gh release view ${config.feedTag} --repo ${config.repo} || gh release create ${config.feedTag} --repo ${config.repo} --latest=false --title "Mac app updates" --notes "What installed copies of the Mac app read to find a new version. Download the app from the latest release."
gh release upload ${config.feedTag} ${relative(root, feed)} --clobber --repo ${config.repo}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)
  release(process.argv.slice(2)).catch((err) => {
    console.error(`release: ${err.stderr?.trim() || err.message}`);
    process.exit(1);
  });
