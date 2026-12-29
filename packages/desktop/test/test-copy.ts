import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

// The built app, copied, with the case runner inside: in a bundle macOS holds a program to the
// bundle's own rules, and keeps its data by the bundle's identifier. The copy's is another than the
// app's, so no test touches what a Docsworth installed on this Mac keeps.

const HERE = resolve(import.meta.dirname, "..");
/** Run against this checkout's `dist` and Node instead, with no bundle: quicker while writing a case. */
export const DEV = process.env.DOCSWORTH_DESKTOP_DEV === "1";
/** On this Mac's own disk, and this checkout's alone: where the checkout is on another drive, macOS asks the person before a service run from there may read anything, its own files too. */
const COPIES = join(tmpdir(), `docsworth-app-copies-${createHash("sha256").update(HERE).digest("hex").slice(0, 8)}`);
export const APP = join(COPIES, "Docsworth.app");
export const RUNNER = join(HERE, ".build/debug/DesktopE2E");
/** The name macOS keeps the test program's data under. */
export const IDENTIFIER = DEV ? "DesktopE2E" : "io.github.docsworth.mac.e2e";
/** A copy to open as a person does. Under a name of its own: a second Docsworth gives way to the first, and the case runner would be one. */
export const OPENED = join(COPIES, "opened/Docsworth.app");
const OPENED_IDENTIFIER = "io.github.docsworth.mac.opened";
/** Another to open beside it, under a name of its own for the same reason. */
export const BESIDE = join(COPIES, "beside/Docsworth.app");
const BESIDE_IDENTIFIER = "io.github.docsworth.mac.beside";

/** What macOS keeps of the test program in this person's own Library: WebKit's data, and what the app remembers. */
export function removeKept(ids = [IDENTIFIER, OPENED_IDENTIFIER, BESIDE_IDENTIFIER]): void {
  const library = join(userInfo().homedir, "Library");
  for (const id of ids)
    for (const path of [...["WebKit", "Caches", "HTTPStorages"].map((d) => join(d, id)), `Preferences/${id}.plist`]) rmSync(join(library, path), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Vitest's global setup; what it returns is the teardown. */
export default function setup(): () => void {
  removeKept();
  if (!DEV) copies();
  return () => {
    removeKept();
    rmSync(COPIES, { recursive: true, force: true });
  };
}

function copies(): void {
  const built = join(HERE, "build/Docsworth.app");
  if (!existsSync(built)) throw new Error("no built app: run `npm run build:desktop` first");
  rmSync(COPIES, { recursive: true, force: true });
  for (const [app, id] of [[APP, IDENTIFIER], [OPENED, OPENED_IDENTIFIER], [BESIDE, BESIDE_IDENTIFIER]] as const) {
    mkdirSync(dirname(app), { recursive: true });
    execFileSync("cp", ["-cR", built, app]);
    execFileSync("plutil", ["-replace", "CFBundleIdentifier", "-string", id, join(app, "Contents/Info.plist")]);
  }
  cpSync(RUNNER, join(APP, "Contents/MacOS/DesktopE2E"));
  // What macOS runs when it opens this copy.
  execFileSync("plutil", ["-replace", "CFBundleExecutable", "-string", "DesktopE2E", join(APP, "Contents/Info.plist")]);
  for (const path of [join(APP, "Contents/MacOS/DesktopE2E"), APP, OPENED, BESIDE]) execFileSync("codesign", ["--force", "--sign", "-", path], { stdio: ["ignore", "ignore", "pipe"] });
}
