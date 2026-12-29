import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- a script, with no types of its own
import { missed } from "../scripts/node-pin.mjs";
// @ts-expect-error -- and another
import { appProblems, compare, highest, problems, release } from "../scripts/release.mjs";

// What release.mjs refuses to release (R21): each reason, and that the command stops there, run whole with
// stand-ins for every program it calls. What the real ones make is tried with `--rehearse`, by hand, and by
// the owner with `--trial`: it takes minutes, and our keys.

const good = { version: "1.2.10", packageVersion: "1.2.10", changes: "", head: "abc", tagged: "abc", npm: "11", github: "11", offered: "1.2.9" };

describe("what a Mac release is made from", () => {
  it("is the public tag's checkout, with nothing changed, and the tarball npm serves", () => {
    expect(problems(good)).toEqual([]);
    expect(problems({ ...good, offered: null })).toEqual([]);
  });

  it.each([
    [{ version: "v1.2.10" }, `"v1.2.10" isn't a version, such as 1.2.3`],
    [{ packageVersion: "1.2.9" }, "this checkout is 1.2.9, not 1.2.10"],
    [{ changes: " M src/cli.ts" }, "this checkout has changes of its own:\n M src/cli.ts"],
    [{ tagged: null }, "docsworth/docsworth has no tag v1.2.10"],
    [{ tagged: "def" }, "this checkout is at abc, and docsworth/docsworth's v1.2.10 at def"],
    [{ npm: null }, "npm doesn't serve @docsworth/cli 1.2.10: release that first"],
    [{ github: null }, "the release v1.2.10 has no tarball"],
    [{ github: "22" }, "npm serves another tarball than the release v1.2.10 holds"],
    [{ offered: "1.2.10" }, "the feed offers 1.2.10 already, and never goes back"],
    [{ offered: "1.10.0" }, "the feed offers 1.10.0 already, and never goes back"],
  ])("isn't one with %o", (change, why) => expect(problems({ ...good, ...change })).toEqual([why]));

  it("goes by numbers, not letters", () => {
    expect(["1.2.10", "1.10.0", "1.2.9", "0.99.0"].sort(compare)).toEqual(["0.99.0", "1.2.9", "1.2.10", "1.10.0"]);
    expect(highest("<sparkle:version>1.2.9</sparkle:version><sparkle:version>1.2.10</sparkle:version>")).toBe("1.2.10");
    expect(() => highest("<rss></rss>")).toThrow("the feed that's out there names no version");
  });

  it("isn't an app with another address or key for its updates", () => {
    const wanted = { SUFeedURL: "https://a.example/appcast.xml", SUPublicEDKey: "ours" };
    expect(appProblems({ ...wanted, CFBundleName: "Docsworth" }, wanted)).toEqual([]);
    expect(appProblems({ SUFeedURL: "https://b.example/appcast.xml" }, wanted)).toEqual([`the app's SUFeedURL is "https://b.example/appcast.xml", not "https://a.example/appcast.xml"`, `the app's SUPublicEDKey is undefined, not "ours"`]);
  });
});

const CONFIG = { repo: "o/r", package: "@o/cli", bundle: "io.example.app", identity: "Developer ID Application: Us (TEAM)", team: "TEAM", notaryProfile: "notary", updateAccount: "us", updateKey: "KEY", feedTag: "feed" };
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));

/** A Mac where 9.9.9 can be released, but for what `wrong` answers in its place: programs by how their command starts. */
function mac(wrong: Record<string, string | null> = {}) {
  const root = mkdtempSync(join(tmpdir(), "docsworth-release-test-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), '{"version":"9.9.9"}');
  const put = (file: string, text: string) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, text), "");
  const after = (args: string[], name: string) => args[args.indexOf(name) + 1]!;
  const signed = "flags=0x10000(runtime)\nTimestamp=Dec 27, 2026\nTeamIdentifier=TEAM\n";
  const can: [string, (args: string[]) => string][] = [
    ["npm pack", (a) => put(join(after(a, "--pack-destination"), "docsworth-cli-9.9.9.tgz"), "the tarball")],
    ["gh release download", (a) => put(join(after(a, "--dir"), "docsworth-cli-9.9.9.tgz"), "the tarball")],
    ["gh api", () => "abc\n"],
    ["git status", () => ""],
    ["git rev-parse", () => "abc\n"],
    ["swift package", () => ""],
    ["generate_keys", () => "KEY\n"],
    ["security find-identity", () => `1) 00 "${CONFIG.identity}"\n`],
    ["xcrun notarytool history", () => ""],
    ["npm ci --ignore-scripts", () => ""],
    ["node bundle.mjs", (a) => put(join(after(a, "--out"), "Docsworth.app/Contents/Info.plist"), "")],
    ["plutil", () => JSON.stringify({ CFBundleIdentifier: "io.example.app", CFBundleVersion: "9.9.9", CFBundleShortVersionString: "9.9.9", SUFeedURL: "https://github.com/docsworth/docsworth/releases/download/desktop-feed/appcast.xml", SUPublicEDKey: "KEY", SUVerifyUpdateBeforeExtraction: true, SURequireSignedFeed: true, SURequireFeedBundleIdentifier: true })],
    ["sh sign.sh", () => ""],
    ["sh -c codesign -dvv", () => signed],
    ["codesign -d --entitlements", (a) => (a.at(-1)!.endsWith("/node") ? "<key>com.apple.security.cs.allow-jit</key>" : "")],
    ["ditto", () => ""],
    ["xcrun notarytool submit", () => '{"id":"1","status":"Accepted"}'],
    ["xcrun notarytool log", () => "node isn't signed"],
    ["xcrun stapler", () => ""],
    ["sh image.sh", (a) => put(a[2]!, "the image")],
    ["codesign --sign", () => ""],
    ["sh -c spctl", () => "accepted\nsource=Notarized Developer ID\n"],
    ["generate_appcast", (a) => put(join(a.at(-1)!, "appcast.xml"), "<sparkle:version>9.9.9</sparkle:version>")],
    ["sign_update", () => ""],
  ];
  const ran: string[] = [];
  const said: string[] = [];
  const run = (program: string, ...args: string[]) => {
    const command = [basename(program), ...args.map((a) => (a.endsWith(".mjs") || a.endsWith(".sh") ? basename(a) : a))].join(" ");
    const found = can.find(([start]) => command.startsWith(start));
    if (!found) throw new Error(`no stand-in for ${command}`);
    ran.push(found[0]);
    const answer = wrong[found[0]];
    if (answer === null) throw new Error(`${found[0]} failed`);
    const does = found[1](args);
    // A stand-in that makes a file makes the wrong one.
    if (answer !== undefined && found[0] === "gh release download") put(join(after(args, "--dir"), "docsworth-cli-9.9.9.tgz"), answer);
    if (answer !== undefined && found[0] === "generate_appcast") put(join(args.at(-1)!, "appcast.xml"), answer);
    return answer ?? does;
  };
  const go = (...argv: string[]): Promise<void> =>
    release(argv, { run, root, made: join(root, "made"), config: CONFIG, say: (text: string) => said.push(text), get: async () => new Response(wrong.feed ?? "", { status: wrong.feed ? 200 : 404 }) });
  return { ran, said, go };
}

describe("the release command", () => {
  it("makes a release and publishes nothing: it says how, the feed last", async () => {
    const { ran, said, go } = mac();
    await go("9.9.9");
    const order = ["npm pack", "node bundle.mjs", "plutil", "sh sign.sh", "sh -c codesign -dvv", "xcrun notarytool submit", "sh image.sh", "sh -c spctl", "generate_appcast"];
    expect([...new Set(ran)].filter((c) => order.includes(c))).toEqual(order);
    // The app and its image, each checked by Apple and by this Mac.
    expect(["xcrun notarytool submit", "sh -c spctl"].map((c) => ran.filter((r) => r === c).length)).toEqual([2, 2]);
    expect(said.at(-1)!.trim().split("\n").map((l) => l.split(" --repo")[0])).toEqual(["gh release upload v9.9.9 made/9.9.9/Docsworth-9.9.9.dmg made/9.9.9/appcast.xml", "gh release view feed", "gh release upload feed made/9.9.9/appcast.xml --clobber"]);
  });

  // `before`: what it must not have got to.
  it.each<[string, Record<string, string | null>, string, string]>([
    ["a checkout with changes", { "git status": " M a.ts\n" }, "node bundle.mjs", "this can't be released:\n- this checkout has changes of its own:\n M a.ts"],
    ["another tarball than the release's", { "gh release download": "another" }, "node bundle.mjs", "this can't be released:\n- npm serves another tarball than the release v9.9.9 holds"],
    ["a version that's been offered", { feed: "<sparkle:version>9.9.9</sparkle:version>" }, "node bundle.mjs", "this can't be released:\n- the feed offers 9.9.9 already, and never goes back"],
    ["another update key in the keychain", { generate_keys: "OTHER" }, "node bundle.mjs", "the keychain's update key is OTHER, and release.json's KEY: "],
    ["no update key in the keychain", { generate_keys: null }, "node bundle.mjs", "the keychain's update key is missing, "],
    ["no certificate", { "security find-identity": "" }, "node bundle.mjs", `the keychain has no valid "${CONFIG.identity}"`],
    ["no key for Apple's service", { "xcrun notarytool history": null }, "node bundle.mjs", `Apple's notary service doesn't take the keychain's "notary"`],
    ["an app that was built wrong", { plutil: '{"CFBundleIdentifier":"io.example.app"}' }, "sh sign.sh", "the app's CFBundleVersion is undefined, not \"9.9.9\""],
    ["a program signed by another team", { "sh -c codesign -dvv": "flags=0x10000(runtime)\nTimestamp=x\nTeamIdentifier=OTHER\n" }, "xcrun notarytool submit", "the app isn't signed by our team"],
    ["a program that isn't hardened", { "sh -c codesign -dvv": "flags=0x0(none)\nTimestamp=x\nTeamIdentifier=TEAM\n" }, "xcrun notarytool submit", "the app isn't hardened"],
    ["a program with no timestamp", { "sh -c codesign -dvv": "flags=0x10000(runtime)\nTeamIdentifier=TEAM\n" }, "xcrun notarytool submit", "the app has no timestamp of Apple's"],
    ["a program with a right too many", { "codesign -d --entitlements": "<key>com.apple.security.cs.disable-library-validation</key>" }, "xcrun notarytool submit", "the app has the rights [com.apple.security.cs.disable-library-validation], not []"],
    ["Apple's no", { "xcrun notarytool submit": '{"id":"1","status":"Invalid"}' }, "sh image.sh", "Apple said Invalid:\nnode isn't signed"],
    ["macOS's no", { "sh -c spctl": "rejected" }, "generate_appcast", "macOS wouldn't open it: rejected"],
    ["a feed of another version", { generate_appcast: "<sparkle:version>9.9.8</sparkle:version>" }, "gh release upload", "the feed offers another version than 9.9.9"],
    ["a feed that isn't signed with our key", { sign_update: null }, "gh release upload", "sign_update failed"],
  ])("stops at %s", async (_, wrong, before, why) => {
    const { ran, said, go } = mac(wrong);
    await expect(go("9.9.9")).rejects.toThrow(why);
    expect(ran).not.toContain(before);
    expect(said.join("\n")).not.toContain("gh release upload");
  });

  it("asks nothing of npm or GitHub for a trial, which it says isn't to be published", async () => {
    const { ran, said, go } = mac();
    await go("--trial");
    expect(ran.filter((c) => /^(npm|gh|git) /.test(c))).toEqual([]);
    expect(ran).toContain("xcrun notarytool submit");
    expect(said.at(-1)).toBe("release: a trial: open the image and try the app, and publish neither");
  });

  it.each([[[]], [["9.9.9", "--trial"]], [["--trial", "--rehearse"]]])("wants one thing to do: %j", async (argv) => {
    await expect(mac().go(...argv)).rejects.toThrow("give it the version to release, or --trial, or --rehearse");
  });
});

describe("the Node inside the app", () => {
  const list = [["v27.0.0", true], ["v26.10.0", false], ["v26.9.1", true], ["v26.9.0", true], ["v26.8.0", true], ["v26.11.0-rc.1", true]].map(([version, security]) => ({ version, security }));
  it("misses a security fix when a later release of its line has one, whatever other lines have", () => {
    expect(missed("26.9.0", list)).toEqual({ newest: "v26.10.0", security: ["v26.9.1"] });
    expect(missed("26.9.1", list)).toEqual({ newest: "v26.10.0", security: [] });
    expect(missed("26.10.0", list)).toEqual({ newest: null, security: [] });
    expect(() => missed("26.7.0", list)).toThrow("nodejs.org's list doesn't have 26.7.0");
  });
});
