// Whether the Node inside the Mac app (node-pin.json) misses a security fix: exits 1 when a later release of
// its line has one, since only a new release of the app gets it to people. `node-pin.yml` runs it every week.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const parts = (version) => version.replace(/^v/, "").split(".").map(Number);
const later = (a, b) => (parts(a).map((n, i) => n - parts(b)[i]).find((d) => d !== 0) ?? 0) > 0;

/** @param {string} pinned @param {{ version: string, security: boolean }[]} releases nodejs.org's own list */
export function missed(pinned, releases) {
  const line = releases.filter((r) => /^v\d+\.\d+\.\d+$/.test(r.version) && parts(r.version)[0] === parts(pinned)[0]);
  // A list without the one we have isn't the list we think it is.
  if (!line.some((r) => r.version === `v${pinned}`)) throw new Error(`nodejs.org's list doesn't have ${pinned}`);
  const newer = line.filter((r) => later(r.version, pinned)).sort((a, b) => (later(a.version, b.version) ? -1 : 1));
  return { newest: newer[0]?.version ?? null, security: newer.filter((r) => r.security).map((r) => r.version) };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "node-pin.json"), "utf8"));
  const answer = await fetch("https://nodejs.org/dist/index.json");
  if (!answer.ok) throw new Error(`nodejs.org answered ${answer.status}`);
  const { newest, security } = missed(version, await answer.json());
  console.log(`node-pin: the Mac app has Node ${version}; ${newest ? `the newest of its line is ${newest}` : "that's the newest of its line"}`);
  if (security.length) {
    console.error(`node-pin: ${security.join(", ")} fixed security since. Put ${newest} in packages/desktop/scripts/node-pin.json, with the SHA-256 that nodejs.org's SHASUMS256.txt gives its darwin-arm64.tar.xz, and release the app`);
    process.exit(1);
  }
}
