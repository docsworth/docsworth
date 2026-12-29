import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, it } from "vitest";
import { runCase, Service } from "./fixtures.js";
import { APP, DEV, removeKept } from "./test-copy.js";

// R20: an app that's installed looks at a feed on this Mac, and takes what's there or refuses it. The app is the
// case runner in the built bundle, without the Node and CLI it doesn't use; the keys are made here and thrown away.

const TOOLS = resolve(import.meta.dirname, "../.build/artifacts/sparkle/Sparkle/bin");
const IDENTIFIER = "io.github.docsworth.mac.e2e.update";
/** Our certificate and the notary service's keychain profile, for the one case that needs Apple (docs/releasing.md). */
const [CERTIFICATE, NOTARY] = [process.env.DOCSWORTH_SIGN_AS, process.env.DOCSWORTH_NOTARY_PROFILE];

type Key = { file: string; shown: string };

/** A key pair as Sparkle's tools and apps take it. */
function keys(dir: string, name: string): Key {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const file = join(dir, name);
  writeFileSync(file, Buffer.from(jwk.d!, "base64url").toString("base64"), { mode: 0o600 });
  return { file, shown: Buffer.from(jwk.x!, "base64url").toString("base64") };
}

const LIMIT = { timeout: 280_000 };

describe.skipIf(DEV).concurrent("an installed app's updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-updates-"));
  const [ours, theirs] = [keys(dir, "ours"), keys(dir, "theirs")];
// Never waited for in place: the feed the other cases are reading is served from here too.
  const run = async (program: string, ...args: string[]) => (await promisify(execFile)(program, args, { env: { ...process.env, CFFIXED_USER_HOME: dir } })).stdout;
  let server: Server;
  let origin: string;

  /** An app of this version, whose updates are `name`'s. `as`: signed with our certificate, as a download is. */
  async function app(at: string, version: string, name: string, { key = ours, as = "-" }: { key?: Key; as?: string } = {}): Promise<string> {
    const made = join(at, "Docsworth.app");
    for (const part of ["Info.plist", "MacOS/DesktopE2E", "Frameworks"]) cpSync(join(APP, "Contents", part), join(made, "Contents", part), { recursive: true, verbatimSymlinks: true });
    const set = (key: string, value: string) => run("plutil", "-replace", key, "-string", value, join(made, "Contents/Info.plist"));
    for (const key of ["CFBundleVersion", "CFBundleShortVersionString"]) await set(key, version);
    await set("CFBundleIdentifier", `${IDENTIFIER}.${name}`);
    await set("SUFeedURL", `${origin}/${name}/appcast.xml`);
    await set("SUPublicEDKey", key.shown);
    // A second and not 20 days: how long it goes on refusing a feed it can't believe (R20's lost key).
    if (name.startsWith("lost-key")) await run("plutil", "-replace", "SUSignedFeedFailureExpirationInterval", "-integer", "1", join(made, "Contents/Info.plist"));
    await set("E2EStarted", join(dir, name, "started"));
    const sign = (path: string) => run("codesign", "--force", "--sign", as, ...(as === "-" ? [] : ["--options", "runtime", "--timestamp"]), path);
    if (as !== "-") for (const part of ["Frameworks/Sparkle.framework/Versions/B/Autoupdate", "Frameworks/Sparkle.framework/Versions/B/Updater.app", "Frameworks/Sparkle.framework"]) await sign(join(made, "Contents", part));
    await sign(made);
    return made;
  }

  /** `name`'s feed and disk image, as release.sh makes them, offering this version. */
  async function offer(name: string, version: string, how: { key?: Key; as?: string; notes?: string } = {}): Promise<{ feed: string; image: string }> {
    const [served, made] = [join(dir, "served", name), join(dir, name, "new")];
    mkdirSync(served, { recursive: true });
    await app(made, version, name, how);
    symlinkSync("/Applications", join(made, "Applications"));
    const image = join(served, `Docsworth-${version}.dmg`);
    await run("/bin/sh", join(import.meta.dirname, "../scripts/image.sh"), made, image, "UDZO");
    if (how.as) {
      await run("codesign", "--sign", how.as, "--timestamp", image);
      await run("xcrun", "notarytool", "submit", image, "--keychain-profile", NOTARY!, "--wait");
      await run("xcrun", "stapler", "staple", image);
    }
    if (how.notes) writeFileSync(image.replace(/dmg$/, "md"), how.notes);
    await run(join(TOOLS, "generate_appcast"), "--ed-key-file", (how.key ?? ours).file, "--embed-release-notes", "--download-url-prefix", `${origin}/${name}/`, "--maximum-deltas", "0", served);
    return { feed: join(served, "appcast.xml"), image };
  }

  const versionOf = async (app: string) => JSON.parse(await run("plutil", "-convert", "json", "-o", "-", join(app, "Contents/Info.plist"))).CFBundleVersion as string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const file = join(dir, "served", decodeURIComponent(new URL(req.url!, "http://x").pathname));
      if (existsSync(file)) createReadStream(file).pipe(res);
      else res.writeHead(404).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  const names: string[] = [];
  const services: Service[] = [];
  afterAll(async () => {
    server.close();
    await Promise.all(services.map((s) => s.remove()));
    removeKept(names.map((n) => `${IDENTIFIER}.${n}`));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 60_000);

  /** Version 1.0.0, installed, looks for an update to itself. */
  async function look(name: string, signal: AbortSignal, { runs = "update", env = {}, commands = {}, as, again = false }: { runs?: string; env?: Record<string, string>; commands?: Record<string, () => unknown>; as?: string; again?: boolean } = {}) {
    names.push(name);
    const installed = again ? join(dir, name, "installed/Docsworth.app") : await app(join(dir, name, "installed"), "1.0.0", name, { as });
    const ran = await runCase(runs, { HOME: dir, PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), ...env }, { ...commands, installed: () => versionOf(installed) }, { signal, program: join(installed, "Contents/MacOS/DesktopE2E") });
    return { ...ran, installed, started: () => (existsSync(join(dir, name, "started")) ? readFileSync(join(dir, name, "started"), "utf8") : null) };
  }

  /** Looks until it's done refusing the feed itself: a second after it first did, which a busy Mac takes in one look. */
  async function outlast(name: string, signal: AbortSignal, as?: string) {
    const first = await look(name, signal, { as });
    if (!first.out.includes("offered nothing, ended with 1000 from 3002: ")) return first;
    await new Promise((done) => setTimeout(done, 1500));
    return look(name, signal, { again: true });
  }

  /** Changes the feed, or the image, that a good offer is. `sign`: the feed again, with our key or another's. */
  type Tamper = (offered: { feed: string; image: string }, sign: (key: { file: string }) => Promise<unknown>) => unknown;
  const change = (file: string, how: (text: string) => string) => {
    const [before, after] = [readFileSync(file, "utf8"), how(readFileSync(file, "utf8"))];
    if (after === before) throw new Error(`nothing to change in ${file}`);
    writeFileSync(file, after);
  };

  it("installs a new version that's signed with our key, and starts it", LIMIT, async ({ signal, expect }) => {
    await offer("good", "1.0.1", { notes: "# What's new\n\n**A page left open** can be written on for a day." });
    const seen = await look("good", signal, { runs: "update-clicked", env: process.env.E2E_PICTURE ? { E2E_PICTURE: process.env.E2E_PICTURE } : {} });
    await expect.poll(seen.started, { timeout: 120_000, message: seen.out }).toBe("1.0.1");
    expect(await versionOf(seen.installed)).toBe("1.0.1");
    await run("codesign", "--verify", "--deep", "--strict", seen.installed);
  });

  it.for<[string, string, string, string, Tamper?]>([
    ["an update with one byte changed", "byte", "1.0.1", "offered 1.0.1, ended with 4005 from 4005 from 3002: EdDSA signature does not match. Data of the update", ({ image }) => {
      const bytes = readFileSync(image);
      bytes[bytes.length >> 1]! ^= 1;
      writeFileSync(image, bytes);
    }],
    ["a feed signed with another key", "feed-key", "1.0.1", "offered nothing, ended with 1000 from 3002: EdDSA signature does not match. Data of the appcast", (_, sign) => sign(theirs)],
    ["a feed with no signature", "no-signature", "1.0.1", "offered nothing, ended with 1000 from 3002: The app has an EdDSA public key, but there is no EdDSA signature in the appcast", ({ feed }) => change(feed, (text) => text.replace(/<!-- sparkle-signatures:[^]*?-->/, ""))],
    ["a feed changed after it was signed", "feed-changed", "1.0.1", "offered nothing, ended with 1000 from 3002: EdDSA signature does not match. Data of the appcast", ({ feed }) => change(feed, (text) => text.replace("<title>Docsworth<", "<title>Docsw0rth<"))],
    ["an update signed with another key, in a feed of ours", "image-key", "1.0.1", "offered 1.0.1, ended with 4005 from 4005 from 3002: EdDSA signature does not match. Data of the update", async ({ feed, image }, sign) => {
      const signature = (await run(join(TOOLS, "sign_update"), "--ed-key-file", theirs.file, "-p", image)).trim();
      change(feed, (text) => text.replace(/sparkle:edSignature="[^"]+"/, `sparkle:edSignature="${signature}"`));
      return sign(ours);
    }],
    ["another app's feed, signed with our key", "other-app", "1.0.1", "offered nothing, ended with 1000 from 1000: The update feed is rejected because SURequireFeedBundleIdentifier", ({ feed }, sign) => {
      change(feed, (text) => text.replace(/(<sparkle:bundleIdentifier>)[^<]+/, "$1io.github.docsworth.other"));
      return sign(ours);
    }],
    ["an older version", "older", "0.9.0", "offered nothing, ended with 1001: "],
    ["an older version that says it's newer", "relabelled", "0.9.0", "offered 1.0.1, ended with 4005 from 10 from 4006: ", ({ feed }, sign) => {
      change(feed, (text) => text.replaceAll("ersion>0.9.0<", "ersion>1.0.1<").replaceAll("ersionString>0.9.0<", "ersionString>1.0.1<"));
      return sign(ours);
    }],
  ])("refuses %s", LIMIT, async ([, name, version, why, tamper], { signal, expect }) => {
    const offered = await offer(name, version);
    await tamper?.(offered, (key) => run(join(TOOLS, "sign_update"), "--ed-key-file", key.file, offered.feed));
    const seen = await look(name, signal);
    expect(seen.out).toContain(why);
    expect([await versionOf(seen.installed), seen.started()]).toEqual(["1.0.0", null]);
  });

  // Were our update key lost, the certificate alone has to bring a new one. Anyone can make a key: nobody else has that.
  it("refuses a new update key that our certificate doesn't vouch for, however long the feed has been refused", LIMIT, async ({ signal, expect }) => {
    await offer("lost-key", "1.0.1", { key: theirs });
    const seen = await outlast("lost-key", signal);
    expect(seen.out).toContain("offered 1.0.1, ended with 4005 from 4005 from 3002: ");
    expect([await versionOf(seen.installed), seen.started()]).toEqual(["1.0.0", null]);
  });

  it.skipIf(!CERTIFICATE || !NOTARY)("takes a new update key from an image that our certificate signed and Apple checked", { timeout: 1_800_000 }, async ({ signal, expect }) => {
    await offer("lost-key-ours", "1.0.1", { key: theirs, as: CERTIFICATE! });
    const seen = await outlast("lost-key-ours", signal, CERTIFICATE!);
    await expect.poll(seen.started, { timeout: 120_000, message: seen.out }).toBe("1.0.1");
    expect((await run("plutil", "-extract", "SUPublicEDKey", "raw", join(seen.installed, "Contents/Info.plist"))).trim()).toBe(theirs.shown);
  });

  it("asks about unsaved edits before an update ends the app, and installs it once it does end", LIMIT, async ({ signal, expect }) => {
    const s = new Service(4957);
    services.push(s);
    await offer("unsaved", "1.0.1");
    await s.install();
    const seen = await look("unsaved", signal, { runs: "update-unsaved", env: s.env, commands: s.commands() as Record<string, () => unknown> });
    await expect.poll(() => versionOf(seen.installed), { timeout: 120_000, message: seen.out }).toBe("1.0.1");
  });
});
